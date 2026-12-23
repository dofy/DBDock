// PostgreSQL wire steps for the N3 loopback stand-in: decline TLS, ask for a
// cleartext password, record it and refuse the login.

const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;

export function pgFixtureFeed(state, chunk) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  const replies = [];
  for (;;) {
    if (state.stage === "startup") {
      if (state.buffer.length < 8) break;
      const length = state.buffer.readInt32BE(0);
      if (length < 8 || state.buffer.length < length) break;
      const code = state.buffer.readInt32BE(4);
      state.buffer = state.buffer.subarray(length);
      if (code === SSL_REQUEST || code === GSSENC_REQUEST) {
        replies.push(Buffer.from("N"));
        continue;
      }
      replies.push(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
      state.stage = "password";
    } else if (state.stage === "password") {
      if (state.buffer.length < 5) break;
      const length = state.buffer.readInt32BE(1);
      if (state.buffer.length < length + 1) break;
      const password = state.buffer[0] === 0x70 ? state.buffer.subarray(5, length + 1).toString("utf8").replace(/\0$/, "") : undefined;
      state.stage = "done";
      return { replies: [...replies, errorResponse(state.message)], password, end: true };
    } else {
      break;
    }
  }
  return { replies, end: state.stage === "done" };
}

function errorResponse(message = "native fixture refuses") {
  const fields = Buffer.from(`SFATAL\0C28P01\0M${String(message).replace(/\0/g, "")}\0\0`);
  const head = Buffer.alloc(5);
  head.write("E", 0);
  head.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([head, fields]);
}
