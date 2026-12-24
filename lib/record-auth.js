'use strict';

const { isDigest, isSegment, hasExactKeys } = require('./format.js');
const { verify } = require('./crypto.js');
const { accessDenied } = require('./permissions.js');
const { storedPublic } = require('./keys.js');

const RECORD_SIGNATURE = 'gs:record-signature:1';

const PROOF_KEYS = [
  'keyId',
  'version',
  'epoch',
  'serial',
  'parent',
  'signature',
];

const authorityOf = (entity) => {
  if (typeof entity.authority === 'string') {
    return { keyId: entity.authority, epoch: 1 };
  }
  return entity.authority;
};

const signatureData = (meta, proof) => [
  meta.id,
  meta.entity,
  meta.scope,
  meta.strategy,
  meta.schema,
  meta.revision,
  meta.deleted,
  meta.heads,
  proof.keyId,
  proof.version,
  proof.epoch,
  proof.serial,
  proof.parent,
];

// The signer is normalized by keySigner: its own private key, or a key of
// the store used for each signature without waiting for unlock
const verifyRecordProof = async (meta, entity, options, keys) => {
  const proof = meta.proof;
  const authority = authorityOf(entity);
  if (!proof) {
    if (authority || entity.sign === 'required') throw accessDenied();
    return;
  }
  // Another member would look signed: the signature covers only these
  if (
    !hasExactKeys(proof, PROOF_KEYS) ||
    !isSegment(proof.keyId) ||
    !Number.isSafeInteger(proof.version) ||
    proof.version < 1 ||
    !Number.isSafeInteger(proof.epoch) ||
    proof.epoch < 0 ||
    !Number.isSafeInteger(proof.serial) ||
    proof.serial < 1 ||
    (proof.parent !== null && !isDigest(proof.parent))
  ) {
    throw accessDenied();
  }
  if (
    authority &&
    (authority.keyId !== proof.keyId || authority.epoch !== proof.epoch)
  ) {
    throw accessDenied();
  }
  const { signer } = options;
  const isOwn = signer?.keyId === proof.keyId;
  const isRaw = isOwn && !signer.isStored;
  let publicKey;
  if (options.resolveSigner) {
    publicKey = await options.resolveSigner(
      proof.keyId,
      proof.version,
      meta,
      proof.epoch,
    );
  } else if (isRaw && (signer.version ?? 1) === proof.version) {
    publicKey = signer.publicKey;
  } else if ((isOwn && signer.isStored) || authority) {
    // Public keys verify in any lock state; only an endorsed version of a
    // signing key of the store is accepted, any other is no proof
    publicKey = await storedPublic(keys, proof.keyId, proof.version);
  }
  if (!publicKey) throw accessDenied();
  const valid = await verify(
    publicKey,
    RECORD_SIGNATURE,
    signatureData(meta, proof),
    proof.signature,
  );
  if (!valid) throw accessDenied();
};

const recordProof = async (fields, entity, previous, plan, options, keys) => {
  const authority = authorityOf(entity);
  if (plan.origin === 'remote') {
    const proof = plan.proof;
    await verifyRecordProof({ ...fields, proof }, entity, options, keys);
    if (previous?.proof && !proof) throw accessDenied();
    return proof;
  }
  if (
    !authority &&
    entity.sign !== 'required' &&
    !plan.sign &&
    !previous?.proof
  ) {
    return null;
  }
  const signer = options.signer;
  if (!signer || (authority && signer.keyId !== authority.keyId)) {
    throw accessDenied();
  }
  return signer.use(async (keys) => {
    const proof = {
      keyId: signer.keyId,
      version: keys.version,
      epoch: authority?.epoch ?? signer.epoch ?? 0,
      serial: (previous?.proof?.serial ?? 0) + 1,
      parent: previous?.revision ?? null,
    };
    const data = signatureData(fields, proof);
    proof.signature = await keys.sign(RECORD_SIGNATURE, data);
    return proof;
  });
};

module.exports = { recordProof, verifyRecordProof };
