'use strict';

const { isDigest, isSegment } = require('./format.js');
const { sign, verify } = require('./crypto.js');
const { accessDenied } = require('./permissions.js');

const RECORD_SIGNATURE = 'gs:record-signature:1';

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

const verifyRecordProof = async (meta, entity, options, keys) => {
  const proof = meta.proof;
  const authority = authorityOf(entity);
  if (!proof) {
    if (authority || entity.sign === 'required') throw accessDenied();
    return;
  }
  if (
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
  let publicKey;
  if (options.resolveSigner) {
    publicKey = await options.resolveSigner(
      proof.keyId,
      proof.version,
      meta,
      proof.epoch,
    );
  } else if (
    options.signer?.keyId === proof.keyId &&
    (options.signer.version ?? 1) === proof.version
  ) {
    publicKey = options.signer.publicKey;
  } else if (authority) {
    publicKey = (await keys.load(proof.keyId, { version: proof.version }))
      ?.publicKey;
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
  if (!signer?.privateKey || (authority && signer.keyId !== authority.keyId)) {
    throw accessDenied();
  }
  const proof = {
    keyId: signer.keyId,
    version: signer.version ?? 1,
    epoch: authority?.epoch ?? signer.epoch ?? 0,
    serial: (previous?.proof?.serial ?? 0) + 1,
    parent: previous?.revision ?? null,
  };
  proof.signature = await sign(
    signer.privateKey,
    RECORD_SIGNATURE,
    signatureData(fields, proof),
  );
  return proof;
};

module.exports = { recordProof, verifyRecordProof };
