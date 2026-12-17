import {
  MAX_CCTP_FIXTURE_INPUT_BYTES,
  scrubIrisFixture,
} from "./cctp-iris-fixture.js";

async function readInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_CCTP_FIXTURE_INPUT_BYTES) {
      throw new RangeError(`Input exceeds ${MAX_CCTP_FIXTURE_INPUT_BYTES} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

try {
  const input = JSON.parse(await readInput()) as unknown;
  const scrubbed = scrubIrisFixture(input);
  process.stdout.write(`${JSON.stringify(scrubbed, null, 2)}\n`);
} catch (error) {
  process.stderr.write(
    `Unable to scrub Iris fixture: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
