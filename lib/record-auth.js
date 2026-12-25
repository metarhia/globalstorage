'use strict';

const { chunksOf, hasExactKeys, isIntegerInRange } = require('metautil');
const { isPlainObject } = require('metautil');

const { isDigest, isSegment, isSortedDigests } = require('./format.js');
const { sameJson, codedError } = require('./format.js');
const { logicalRevision } = require('./records.js');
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

// A signature of some of the heads that compete: those its signer made, with
// the schema and the deletion mark the record had then
const PART_KEYS = ['heads', 'schema', 'deleted', 'proof'];
// Each signature has a limit of its own: under a shared one a signer could
// name so many heads that no signature of another fits beside his
const MAX_PART_HEADS = 16;
const MAX_PARTS = 256;
const MAX_SERIAL = Number.MAX_SAFE_INTEGER;

// The signatures of a record as parts: of all its heads, or of some
const signedParts = (meta) => {
  if (!meta?.proof) return meta?.proofs ?? [];
  const { heads, schema, deleted, proof } = meta;
  return [{ heads, schema, deleted, proof }];
};

const proofOf = ({ proof, proofs }) => {
  if (proof) return { proof };
  return proofs ? { proofs } : {};
};

const isSignedRecord = (meta) => signedParts(meta).length > 0;

// The heads among `heads` that a signature of the record names
const signedHeads = (meta, heads) => {
  const named = new Set(signedParts(meta).flatMap((part) => part.heads));
  return heads.filter((hash) => named.has(hash));
};

// Who signed which of `heads`. Two people can make the very same version, and
// then each signature of it counts
const signersOf = (part, heads) => {
  const { keyId } = part.proof;
  const named = part.heads.filter((hash) => heads.includes(hash));
  return named.map((hash) => `${hash}:${keyId}`);
};

// The parts that say of one of `heads` what no earlier one does. The limit
// takes only those of a head that another part names
const partsOf = (heads, parts) => {
  const kept = new Set();
  const left = new Set(heads);
  for (const part of parts) {
    const found = part.heads.filter((hash) => left.delete(hash));
    if (found.length > 0) kept.add(part);
  }
  const known = new Set();
  for (const part of kept) {
    for (const signer of signersOf(part, heads)) known.add(signer);
  }
  for (const part of parts) {
    if (kept.size === MAX_PARTS) break;
    const signers = signersOf(part, heads);
    if (signers.every((signer) => known.has(signer))) continue;
    for (const signer of signers) known.add(signer);
    kept.add(part);
  }
  return [...kept];
};

// `{ proof }` for one signature of the whole record, else `{ proofs }`
const joinedProofs = (fields, parts) => {
  const { heads, schema, deleted } = fields;
  const proofs = partsOf(heads, parts);
  if (proofs.length === 0) return {};
  const [{ proof }] = proofs;
  const whole = [{ heads, schema, deleted, proof }];
  return sameJson(proofs, whole) ? { proof } : { proofs };
};

const authorityOf = (entity) => {
  if (typeof entity.authority === 'string') {
    return { keyId: entity.authority, epoch: 1 };
  }
  return entity.authority;
};

// The signatures of a record with these fields after an import. An authority
// signs all heads, and its latest signature takes the place of the earlier
const importedProofs = (fields, entity, previous, message) => {
  const parts = [message, previous].flatMap(signedParts);
  const isAuthority = Boolean(authorityOf(entity));
  return joinedProofs(fields, isAuthority ? parts.slice(0, 1) : parts);
};

// Whether the message has a signature of one of `heads` that the record lacks
const addsSignature = (message, previous, heads) => {
  const signersIn = (meta) =>
    signedParts(meta).flatMap((part) => signersOf(part, heads));
  const known = new Set(signersIn(previous));
  return signersIn(message).some((signer) => !known.has(signer));
};

// Whether a local write stores a signature: one that the entity, the caller
// or a signature the record already has asks for
const isSignedWrite = (entity, previous, sign) =>
  Boolean(authorityOf(entity)) ||
  entity.sign === 'required' ||
  Boolean(sign) ||
  isSignedRecord(previous);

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

// Whether the key is accepted; its signature then has to be valid. The signer
// is normalized by keySigner: its own private key, or a key of the store used
// for each signature without waiting for unlock
const verifyProof = async (meta, entity, options, keys) => {
  const { proof } = meta;
  const authority = authorityOf(entity);
  // Another member would look signed: the signature covers only these
  if (
    !hasExactKeys(proof, PROOF_KEYS) ||
    !isSegment(proof.keyId) ||
    !isIntegerInRange(proof.version, 1) ||
    !isIntegerInRange(proof.epoch) ||
    !isIntegerInRange(proof.serial, 1) ||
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
  if (!publicKey) return false;
  const valid = await verify(
    publicKey,
    RECORD_SIGNATURE,
    signatureData(meta, proof),
    proof.signature,
  );
  if (!valid) throw accessDenied();
  return true;
};

// Each part says who signed a head of the record as no other does, and all
// together name every head where the entity requires signatures. An authority
// signs all heads itself. A key that is not accepted, of a member who left or
// of one not known here yet, takes away its own signature alone: anyone could
// add one to the version of another. A head that loses all it had is refused
const verifyParts = async (meta, entity, options, keys) => {
  const { proofs, heads } = meta;
  const isList = Array.isArray(proofs) && proofs.length > 0;
  const isAllowed = meta.strategy === 'versioned' && !authorityOf(entity);
  if (!isList || !isAllowed || meta.proof || proofs.length > MAX_PARTS) {
    throw accessDenied();
  }
  for (const part of proofs) {
    const isPart =
      hasExactKeys(part, PART_KEYS) &&
      isSortedDigests(part.heads, MAX_PART_HEADS) &&
      isIntegerInRange(part.schema, 1) &&
      typeof part.deleted === 'boolean' &&
      isPlainObject(part.proof);
    if (!isPart) throw accessDenied();
  }
  if (partsOf(heads, proofs).length < proofs.length) throw accessDenied();
  const isWhole = signedHeads(meta, heads).length === heads.length;
  if (entity.sign === 'required' && !isWhole) throw accessDenied();
  const { proofs: parts, ...header } = meta;
  const accepted = [];
  for (const part of parts) {
    const signed = { ...header, ...part };
    signed.revision = await logicalRevision(signed);
    const isAccepted = await verifyProof(signed, entity, options, keys);
    if (isAccepted) accepted.push(part);
  }
  if (accepted.length === parts.length) return meta;
  const named = signedHeads({ proofs: accepted }, heads);
  if (named.length < signedHeads(meta, heads).length) throw accessDenied();
  return { ...header, ...joinedProofs(meta, accepted) };
};

// The metadata with the signatures that count, the same when all do
const verifyRecordProof = async (meta, entity, options, keys) => {
  if (meta.proofs !== undefined) {
    return verifyParts(meta, entity, options, keys);
  }
  if (meta.proof) {
    // It is one part of the record once other heads compete with these
    const isPart = meta.strategy === 'versioned' && !authorityOf(entity);
    const isLong = isPart && meta.heads.length > MAX_PART_HEADS;
    if (isLong) throw accessDenied();
    const isAccepted = await verifyProof(meta, entity, options, keys);
    if (!isAccepted) throw accessDenied();
  } else if (authorityOf(entity) || entity.sign === 'required') {
    throw accessDenied();
  }
  return meta;
};

// The heads a local write signs: the ones it made, also when another writer
// has made the same. The others keep the signatures they have. Where the
// entity requires signatures it signs also a head that has none
const headsToSign = (fields, entity, previous, nodes) => {
  const made = new Set(nodes.map(([hash]) => hash));
  const named = signedHeads(previous, fields.heads);
  const isRequired = entity.sign === 'required';
  const isOwn = (hash) =>
    made.has(hash) || (isRequired && !named.includes(hash));
  return fields.heads.filter(isOwn);
};

// The proof of a local write, `{ proof }` or `{ proofs }`
const signedProof = async (fields, entity, previous, plan, signer) => {
  const authority = authorityOf(entity);
  const earlier = signedParts(previous);
  const serials = earlier.map((part) => part.proof.serial);
  const last = Math.max(0, ...serials);
  // A signer may name the last number: the next signature repeats it. Replicas
  // take only a higher one from an authority, so nothing follows its last
  if (authority && last === MAX_SERIAL) {
    throw codedError('ELIMIT', 'The authority has used its last serial');
  }
  const serial = Math.min(last + 1, MAX_SERIAL);
  const sign = async (meta, keys) => {
    const proof = {
      keyId: signer.keyId,
      version: keys.version,
      epoch: authority?.epoch ?? signer.epoch ?? 0,
      serial,
      parent: previous?.revision ?? null,
    };
    const data = signatureData(meta, proof);
    proof.signature = await keys.sign(RECORD_SIGNATURE, data);
    return proof;
  };
  const isPartial = entity.strategy === 'versioned' && !authority;
  if (!isPartial) {
    return signer.use(async (keys) => ({ proof: await sign(fields, keys) }));
  }
  const { schema, deleted } = fields;
  const made = headsToSign(fields, entity, previous, plan.nodes);
  const own = await signer.use(async (keys) => {
    const parts = [];
    for (const heads of chunksOf(made, MAX_PART_HEADS)) {
      const part = { ...fields, heads };
      part.revision = await logicalRevision(part);
      parts.push({ heads, schema, deleted, proof: await sign(part, keys) });
    }
    return parts;
  });
  return joinedProofs(fields, own.concat(earlier));
};

// The proof of a write, `{ proof }` or `{ proofs }`, empty without one
const recordProof = async (fields, entity, previous, plan, options, keys) => {
  const authority = authorityOf(entity);
  if (plan.origin === 'remote') {
    const { proof, proofs } = plan;
    const given = proofs ? { proofs } : {};
    if (proof) given.proof = proof;
    const signed = { ...fields, ...given };
    const accepted = await verifyRecordProof(signed, entity, options, keys);
    if (isSignedRecord(previous) && !isSignedRecord(accepted)) {
      throw accessDenied();
    }
    return proofOf(accepted);
  }
  if (!isSignedWrite(entity, previous, plan.sign)) return {};
  const signer = options.signer;
  if (!signer || (authority && signer.keyId !== authority.keyId)) {
    throw accessDenied();
  }
  const given = await signedProof(fields, entity, previous, plan, signer);
  const signed = { ...fields, ...given };
  const accepted = await verifyRecordProof(signed, entity, options, keys);
  // The write asks for this signature: it is not one to leave out
  const isSigner = (part) => part.proof.keyId === signer.keyId;
  if (!signedParts(accepted).some(isSigner)) throw accessDenied();
  return proofOf(accepted);
};

module.exports = {
  isSignedRecord,
  signedHeads,
  importedProofs,
  addsSignature,
  isSignedWrite,
  verifyRecordProof,
  recordProof,
};
