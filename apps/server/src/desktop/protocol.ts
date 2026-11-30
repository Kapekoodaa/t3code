/**
 * Length-prefixed frames shared with native/desktop-worker.
 *
 * u32le payload_len | u8 opcode | body
 * payload_len counts the opcode and the body. Every body starts with u32le request_id.
 * Unsolicited events use request id 0.
 */

import {
  DESKTOP_PROTOCOL_VERSION,
  DesktopSessionError,
  type DesktopAction,
} from "@t3tools/contracts";

export const PROTOCOL_VERSION = DESKTOP_PROTOCOL_VERSION;
const MAX_PAYLOAD = 8_000_000;
const MAX_TEXT_BYTES = 4_096;

export const OP_HELLO = 1;
const OP_LIST = 2;
const OP_START = 3;
const OP_STOP = 4;
const OP_ACT = 5;
const OP_CAPTURE = 6;
const OP_OVERRIDE = 7;
const OP_CURSOR = 8;
const OP_LIVE = 9;
const OP_ERROR = 10;
const OP_SUBSCRIBE = 11;

const KIND: Record<DesktopAction["kind"], number> = {
  move: 0,
  click: 1,
  doubleClick: 2,
  rightClick: 3,
  drag: 4,
  scroll: 5,
  type: 6,
  keyPress: 7,
  wait: 8,
};

const ERROR_CODE: Record<number, DesktopSessionError["code"]> = {
  1: "bad_version",
  2: "no_session",
  3: "out_of_display",
  4: "human_override",
  5: "capture_failed",
  6: "input_failed",
  7: "bad_request",
  8: "bad_request",
  9: "bad_request",
  10: "bad_request",
};

export interface RawDisplay {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scaleX100: number;
  readonly primary: boolean;
  readonly name: string;
}

export interface RawFrame {
  readonly sessionId: number;
  readonly displayId: number;
  readonly width: number;
  readonly height: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly humanOverride: boolean;
  readonly skipped: boolean;
  readonly tileHash: bigint;
  readonly jpeg: Uint8Array;
  readonly windowTitle: string;
}

export type WorkerRequest =
  | { readonly _tag: "Hello" }
  | { readonly _tag: "List" }
  | {
      readonly _tag: "Start";
      readonly displayId: number;
      readonly mode: number;
      readonly liveFps: number;
      readonly ruler: boolean;
    }
  | { readonly _tag: "Stop"; readonly sessionId: number }
  | {
      readonly _tag: "Act";
      readonly sessionId: number;
      readonly actions: ReadonlyArray<DesktopAction>;
    }
  | { readonly _tag: "Capture"; readonly sessionId: number; readonly purpose: 0 | 1 }
  | { readonly _tag: "Override"; readonly sessionId: number; readonly enabled: boolean }
  | {
      readonly _tag: "Subscribe";
      readonly sessionId: number;
      readonly enabled: boolean;
      readonly fps: number;
    };

export type WorkerSuccess =
  | {
      readonly _tag: "Hello";
      readonly version: number;
      readonly captureReady: boolean;
      readonly inputReady: boolean;
    }
  | { readonly _tag: "Displays"; readonly displays: ReadonlyArray<RawDisplay> }
  | { readonly _tag: "Started"; readonly sessionId: number; readonly display: RawDisplay }
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Frame"; readonly frame: RawFrame }
  | { readonly _tag: "Override"; readonly humanOverride: boolean }
  | { readonly _tag: "Subscribed"; readonly enabled: boolean };

export type WorkerPush =
  | {
      readonly _tag: "Cursor";
      readonly sessionId: number;
      readonly x: number;
      readonly y: number;
      readonly humanOverride: boolean;
      readonly reason: number;
    }
  | { readonly _tag: "Live"; readonly frame: RawFrame };

export class ProtocolError {
  readonly _tag = "ProtocolError";
  readonly message: string;

  constructor(message: string) {
    this.message = message;
  }
}

class Writer {
  private readonly parts: Buffer[] = [];

  u8(value: number) {
    const bytes = Buffer.alloc(1);
    bytes.writeUInt8(value);
    this.parts.push(bytes);
  }

  u16(value: number) {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16LE(value);
    this.parts.push(bytes);
  }

  u32(value: number) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value >>> 0);
    this.parts.push(bytes);
  }

  i32(value: number) {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32LE(value);
    this.parts.push(bytes);
  }

  text(value: string) {
    const bytes = Buffer.from(value, "utf8");
    if (bytes.length > MAX_TEXT_BYTES) {
      throw new ProtocolError("text too long");
    }
    this.u16(bytes.length);
    this.parts.push(bytes);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

class Reader {
  private offset = 0;
  private readonly buffer: Buffer;

  constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  private take(length: number): Buffer {
    if (this.buffer.length - this.offset < length) {
      throw new ProtocolError("truncated frame");
    }
    const start = this.offset;
    this.offset += length;
    return this.buffer.subarray(start, this.offset);
  }

  rest(): number {
    return this.buffer.length - this.offset;
  }

  u8(): number {
    return this.take(1).readUInt8(0);
  }

  u16(): number {
    return this.take(2).readUInt16LE(0);
  }

  u32(): number {
    return this.take(4).readUInt32LE(0);
  }

  i32(): number {
    return this.take(4).readInt32LE(0);
  }

  u64(): bigint {
    return this.take(8).readBigUInt64LE(0);
  }

  text(): string {
    const length = this.u16();
    if (length > MAX_TEXT_BYTES) {
      throw new ProtocolError("text too long");
    }
    return this.take(length).toString("utf8");
  }

  copy(length: number): Uint8Array {
    return Buffer.from(this.take(length));
  }
}

function encodeFrame(opcode: number, body: Buffer): Buffer {
  if (1 + body.length > MAX_PAYLOAD) {
    throw new ProtocolError("frame too large");
  }
  const frame = Buffer.alloc(4 + 1 + body.length);
  frame.writeUInt32LE(1 + body.length, 0);
  frame.writeUInt8(opcode, 4);
  body.copy(frame, 5);
  return frame;
}

function requestOpcode(request: WorkerRequest): number {
  switch (request._tag) {
    case "Hello":
      return OP_HELLO;
    case "List":
      return OP_LIST;
    case "Start":
      return OP_START;
    case "Stop":
      return OP_STOP;
    case "Act":
      return OP_ACT;
    case "Capture":
      return OP_CAPTURE;
    case "Override":
      return OP_OVERRIDE;
    case "Subscribe":
      return OP_SUBSCRIBE;
  }
}

function writeAction(writer: Writer, action: DesktopAction) {
  writer.u8(KIND[action.kind]);
  writer.i32(action.x ?? 0);
  writer.i32(action.y ?? 0);
  writer.i32(action.x2 ?? 0);
  writer.i32(action.y2 ?? 0);
  writer.i32(action.scrollX ?? 0);
  writer.i32(action.scrollY ?? 0);
  writer.u16(action.delayMs ?? 0);
  writer.text(action.text ?? "");
  writer.text(action.key ?? "");
}

export function encodeRequest(requestId: number, request: WorkerRequest): Buffer {
  const writer = new Writer();
  writer.u32(requestId);
  switch (request._tag) {
    case "Hello":
      writer.u32(PROTOCOL_VERSION);
      break;
    case "List":
      break;
    case "Start":
      writer.u32(request.displayId);
      writer.u8(request.mode);
      writer.u16(request.liveFps);
      writer.u8(request.ruler ? 1 : 0);
      break;
    case "Stop":
      writer.u32(request.sessionId);
      break;
    case "Act":
      if (request.actions.length > 64) {
        throw new ProtocolError("too many actions");
      }
      writer.u32(request.sessionId);
      writer.u16(request.actions.length);
      for (const action of request.actions) {
        writeAction(writer, action);
      }
      break;
    case "Capture":
      writer.u32(request.sessionId);
      writer.u8(request.purpose);
      break;
    case "Override":
      writer.u32(request.sessionId);
      writer.u8(request.enabled ? 1 : 0);
      break;
    case "Subscribe":
      writer.u32(request.sessionId);
      writer.u8(request.enabled ? 1 : 0);
      writer.u16(request.fps);
      break;
  }
  return encodeFrame(requestOpcode(request), writer.finish());
}

function readDisplay(reader: Reader): RawDisplay {
  return {
    id: reader.u32(),
    x: reader.i32(),
    y: reader.i32(),
    width: reader.u32(),
    height: reader.u32(),
    scaleX100: reader.u16(),
    primary: reader.u8() !== 0,
    name: reader.text(),
  };
}

function readFrame(reader: Reader): RawFrame {
  const sessionId = reader.u32();
  const displayId = reader.u32();
  const width = reader.u32();
  const height = reader.u32();
  const displayWidth = reader.u32();
  const displayHeight = reader.u32();
  const cursorX = reader.i32();
  const cursorY = reader.i32();
  const humanOverride = reader.u8() !== 0;
  const skipped = reader.u8() !== 0;
  const tileHash = reader.u64();
  const jpegLength = reader.u32();
  if (jpegLength > MAX_PAYLOAD / 2) {
    throw new ProtocolError("jpeg too large");
  }
  const jpeg = reader.copy(jpegLength);
  const windowTitle = reader.text();
  return {
    sessionId,
    displayId,
    width,
    height,
    displayWidth,
    displayHeight,
    cursorX,
    cursorY,
    humanOverride,
    skipped,
    tileHash,
    jpeg,
    windowTitle,
  };
}

function sessionError(code: number, message: string): DesktopSessionError {
  return new DesktopSessionError({
    code: ERROR_CODE[code] ?? "bad_request",
    message: message.length > 0 ? message : "desktop worker rejected the request",
  });
}

export function decodeBody(
  opcode: number,
  body: Buffer,
): {
  readonly requestId: number;
  readonly message: WorkerSuccess | WorkerPush | DesktopSessionError;
} {
  const reader = new Reader(body);
  const requestId = reader.u32();
  if (opcode === OP_ERROR) {
    const code = reader.u16();
    const message = reader.text();
    return { requestId, message: sessionError(code, message) };
  }
  if (opcode === OP_CURSOR) {
    return {
      requestId,
      message: {
        _tag: "Cursor",
        sessionId: reader.u32(),
        x: reader.i32(),
        y: reader.i32(),
        humanOverride: reader.u8() !== 0,
        reason: reader.u8(),
      },
    };
  }
  let message: WorkerSuccess | WorkerPush;
  switch (opcode) {
    case OP_HELLO:
      message = {
        _tag: "Hello",
        version: reader.u32(),
        captureReady: reader.u8() !== 0,
        inputReady: reader.u8() !== 0,
      };
      break;
    case OP_LIST: {
      const count = reader.u16();
      const displays: RawDisplay[] = [];
      for (let index = 0; index < count; index += 1) {
        displays.push(readDisplay(reader));
      }
      message = { _tag: "Displays", displays };
      break;
    }
    case OP_START:
      message = { _tag: "Started", sessionId: reader.u32(), display: readDisplay(reader) };
      break;
    case OP_STOP:
      message = { _tag: "Stopped" };
      break;
    case OP_ACT:
    case OP_CAPTURE:
      message = { _tag: "Frame", frame: readFrame(reader) };
      break;
    case OP_LIVE:
      message = { _tag: "Live", frame: readFrame(reader) };
      break;
    case OP_OVERRIDE:
      message = { _tag: "Override", humanOverride: reader.u8() !== 0 };
      break;
    case OP_SUBSCRIBE:
      message = { _tag: "Subscribed", enabled: reader.u8() !== 0 };
      break;
    default:
      throw new ProtocolError(`unknown opcode ${opcode}`);
  }
  if (reader.rest() !== 0) {
    throw new ProtocolError("trailing bytes");
  }
  return { requestId, message };
}

export interface ParsedFrame {
  readonly opcode: number;
  readonly body: Buffer;
}

/** Pull every complete frame out of `buffer`. `rest` keeps a partial tail. */
export function takeFrames(buffer: Buffer): {
  readonly frames: ReadonlyArray<ParsedFrame>;
  readonly rest: Buffer;
} {
  const frames: ParsedFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readUInt32LE(offset);
    if (length === 0 || length > MAX_PAYLOAD) {
      throw new ProtocolError("bad frame length");
    }
    if (buffer.length - offset < 4 + length) break;
    const opcode = buffer.readUInt8(offset + 4);
    const body = Buffer.from(buffer.subarray(offset + 5, offset + 4 + length));
    frames.push({ opcode, body });
    offset += 4 + length;
  }
  return { frames, rest: Buffer.from(buffer.subarray(offset)) };
}
