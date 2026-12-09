import type {
  BinaryPreview,
  BinaryPreviewReference,
  BinaryReader,
  BinaryReference,
  BinaryStore,
  SealedBinaryReference,
} from './binary.js';

export interface MediaOptions<Resource, Reader> {
  contentType?: string;
  signal?: AbortSignal;
  /**
   * An open reader issued by the same store for exactly the requested
   * resource; it stays open. Any other reader is rejected before any bytes.
   */
  reader?: Reader;
  /**
   * Called for every request with the resource actually served; the
   * resource is served only when it returns `true`.
   */
  authorize?: (resource: Resource) => boolean | Promise<boolean>;
  /** Receives a promise settled when the body ends, fails or is cancelled. */
  waitUntil?: (lifetime: Promise<void>) => void;
}

export function serveMedia(
  binary: BinaryStore,
  request: Request,
  reference: BinaryReference,
  options?: MediaOptions<SealedBinaryReference, BinaryReader> & {
    pending?: false;
  },
): Promise<Response>;

export function serveMedia(
  binary: BinaryStore,
  request: Request,
  reference: BinaryPreviewReference,
  options: MediaOptions<BinaryPreviewReference, BinaryPreview> & {
    pending: true;
  },
): Promise<Response>;
