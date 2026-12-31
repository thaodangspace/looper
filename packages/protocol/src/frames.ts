import { ProtocolError } from "./errors.js";
import { type Direction, type FrameFor, validateFrame } from "./messages.js";

/** UTF-8 payload bytes per line, excluding the terminating LF. */
export const MAX_FRAME_BYTES = 1024 * 1024;

function checkLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FRAME_BYTES) {
    throw new ProtocolError("INVALID_INPUT", "Invalid frame limit");
  }
}

function checkSize(size: number, limit: number): void {
  if (size > limit) throw new ProtocolError("INVALID_INPUT", "Frame too large");
}

export function encodeFrame<D extends Direction>(
  frame: FrameFor<D>, direction: D, maxBytes = MAX_FRAME_BYTES,
): Buffer {
  checkLimit(maxBytes);
  const json = JSON.stringify(validateFrame(frame, direction));
  checkSize(Buffer.byteLength(json), maxBytes);
  return Buffer.from(json + "\n");
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeFrame<D extends Direction>(
  bytes: Uint8Array, direction: D, maxBytes = MAX_FRAME_BYTES,
): FrameFor<D> {
  checkLimit(maxBytes);
  checkSize(bytes.length - 1, maxBytes);
  const cr = bytes.indexOf(13);
  if (bytes.indexOf(10) !== bytes.length - 1 || !bytes.length || (cr !== -1 && cr !== bytes.length - 2)) {
    throw new ProtocolError("INVALID_INPUT", "Expected one complete frame");
  }
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new ProtocolError("INVALID_INPUT", "Invalid UTF-8 or JSON");
  }
  return validateFrame(value, direction);
}

export class FrameReader<D extends Direction> {
  private buffer = Buffer.alloc(0);
  private length = 0;
  private closed = false;

  constructor(private readonly direction: D, private readonly maxBytes = MAX_FRAME_BYTES) {
    checkLimit(maxBytes);
  }

  private append(part: Uint8Array): void {
    const needed = this.length + part.length;
    if (needed > this.buffer.length) {
      const capacity = Math.max(needed, 256, this.buffer.length * 2);
      const next = Buffer.alloc(Math.min(capacity, this.maxBytes + 1));
      this.buffer.copy(next, 0, 0, this.length);
      this.buffer = next;
    }
    this.buffer.set(part, this.length);
    this.length = needed;
  }

  /** Keep only a bounded partial line; a malformed stream must be discarded. */
  push(chunk: Uint8Array): FrameFor<D>[] {
    if (this.closed) throw new ProtocolError("INVALID_INPUT", "Frame reader closed");
    const frames: FrameFor<D>[] = [];
    try {
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start);
        const end = lf === -1 ? chunk.length : lf;
        checkSize(this.length + end - start, this.maxBytes);
        if (lf === -1) {
          this.append(chunk.subarray(start));
          break;
        }
        let line = chunk.subarray(start, lf + 1);
        if (this.length) {
          this.append(line);
          line = this.buffer.subarray(0, this.length);
        }
        frames.push(decodeFrame(line, this.direction, this.maxBytes));
        this.length = 0;
        start = lf + 1;
      }
      return frames;
    } catch (error) {
      this.closed = true;
      throw error;
    }
  }

  finish(): void {
    this.closed = true;
    if (this.length) throw new ProtocolError("INVALID_INPUT", "Truncated frame");
  }
}
