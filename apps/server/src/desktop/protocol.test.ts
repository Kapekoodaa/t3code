import { DesktopSessionError } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { decodeBody, encodeRequest, OP_HELLO, takeFrames } from "./protocol.ts";

const isDesktopSessionError = Schema.is(DesktopSessionError);

describe("desktop protocol", () => {
  it("round-trips hello and a click", () => {
    const hello = encodeRequest(7, { _tag: "Hello" });
    assert.equal(hello.readUInt32LE(0), hello.length - 4);
    assert.equal(hello.readUInt8(4), OP_HELLO);
    const taken = takeFrames(hello);
    assert.equal(taken.frames.length, 1);
    assert.equal(taken.rest.length, 0);

    const response = Buffer.alloc(4 + 4 + 1 + 1);
    response.writeUInt32LE(7, 0);
    response.writeUInt32LE(1, 4);
    response.writeUInt8(0, 8);
    response.writeUInt8(0, 9);
    const decoded = decodeBody(OP_HELLO, response);
    assert.equal(decoded.requestId, 7);
    assert.deepEqual(decoded.message, {
      _tag: "Hello",
      version: 1,
      captureReady: false,
      inputReady: false,
    });

    const click = encodeRequest(3, {
      _tag: "Act",
      sessionId: 1,
      actions: [{ kind: "click", x: 3, y: 4, text: "café — ok" }],
    });
    const parsed = takeFrames(Buffer.concat([click.subarray(0, 5), click.subarray(5)]));
    assert.equal(parsed.frames.length, 1);
    const body = parsed.frames[0]?.body;
    assert.ok(body);
    assert.equal(body.readUInt32LE(0), 3);
    assert.equal(body.readUInt32LE(4), 1);
    assert.equal(body.readUInt16LE(8), 1);
    assert.equal(body.readUInt8(10), 1);
    assert.equal(body.readInt32LE(11), 3);
    assert.equal(body.readInt32LE(15), 4);
  });

  it("decodes a worker error and a skipped jpeg frame", () => {
    const error = Buffer.alloc(4 + 2 + 2 + 2);
    error.writeUInt32LE(9, 0);
    error.writeUInt16LE(4, 4);
    error.writeUInt16LE(2, 6);
    error.write("no", 8, "utf8");
    const decoded = decodeBody(10, error);
    assert.equal(decoded.requestId, 9);
    assert.equal(
      isDesktopSessionError(decoded.message) ? decoded.message.code : undefined,
      "human_override",
    );

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const body = Buffer.alloc(4 + 4 + 4 + 4 + 4 + 4 + 4 + 4 + 4 + 1 + 1 + 8 + 4 + jpeg.length + 2);
    let offset = 0;
    const u32 = (value: number) => {
      body.writeUInt32LE(value, offset);
      offset += 4;
    };
    const i32 = (value: number) => {
      body.writeInt32LE(value, offset);
      offset += 4;
    };
    u32(4);
    u32(2);
    u32(8);
    u32(40);
    u32(20);
    u32(640);
    u32(480);
    i32(3);
    i32(4);
    body.writeUInt8(0, offset);
    offset += 1;
    body.writeUInt8(1, offset);
    offset += 1;
    body.writeBigUInt64LE(0x9en, offset);
    offset += 8;
    u32(jpeg.length);
    jpeg.copy(body, offset);
    offset += jpeg.length;
    body.writeUInt16LE(0, offset);
    const frame = decodeBody(6, body.subarray(0, offset + 2));
    assert.equal(frame.requestId, 4);
    if (isDesktopSessionError(frame.message) || frame.message._tag !== "Frame") {
      assert.fail("expected a frame");
    }
    assert.equal(frame.message.frame.skipped, true);
    assert.deepEqual(Buffer.from(frame.message.frame.jpeg), jpeg);
    assert.equal(frame.message.frame.tileHash, 0x9en);
  });
});
