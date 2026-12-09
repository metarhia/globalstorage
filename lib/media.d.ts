import type {
  BinaryPreview,
  BinaryPreviewReference,
  BinaryReader,
  BinaryReference,
  BinaryStore,
} from './binary.js';

export interface MediaOptions<Reference = BinaryReference> {
  contentType?: string;
  signal?: AbortSignal;
  reader?: Reference extends BinaryPreviewReference
    ? BinaryPreview
    : BinaryReader;
  authorize?: (
    reference: Reference,
  ) => boolean | void | Promise<boolean | void>;
  waitUntil?: (lifetime: Promise<void>) => void;
}

export function serveMedia(
  binary: BinaryStore,
  request: Request,
  reference: BinaryReference,
  options?: MediaOptions & { pending?: false },
): Promise<Response>;

export function serveMedia(
  binary: BinaryStore,
  request: Request,
  reference: BinaryPreviewReference,
  options: MediaOptions<BinaryPreviewReference> & { pending: true },
): Promise<Response>;
