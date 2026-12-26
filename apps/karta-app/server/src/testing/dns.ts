/** A name server of the tests' own, on this computer. */
import dgram from "node:dgram";
import type { AddressInfo } from "node:net";

export interface DnsRecords {
  A?: string[];
  /** As eight groups, written out. */
  AAAA?: string[];
}

export interface TestDns {
  /** For `servers` of the resolver. */
  address: string;
  /** What was asked, as "A name". */
  asked: string[];
  close(): Promise<void>;
}

const TYPES: Record<number, keyof DnsRecords> = { 1: "A", 28: "AAAA" };

/**
 * `answer` says what a name has: records, "missing" for a name that doesn't
 * exist, or "silence". Asked for each type, so one of the two can stay silent.
 */
export async function startDns(
  answer: (name: string, type: keyof DnsRecords) => DnsRecords | "missing" | "silence",
): Promise<TestDns> {
  const asked: string[] = [];
  const socket = dgram.createSocket("udp4");
  socket.on("message", (query, from) => {
    const labels: string[] = [];
    let at = 12;
    for (let n = query[at] ?? 0; n > 0; n = query[at] ?? 0) {
      labels.push(query.toString("latin1", at + 1, at + 1 + n));
      at += n + 1;
    }
    const type = TYPES[query.readUInt16BE(at + 1)];
    if (!type) return;
    const name = labels.join(".").toLowerCase();
    asked.push(`${type} ${name}`);
    const found = answer(name, type);
    if (found === "silence") return;
    const question = query.subarray(12, at + 5);
    const values = found === "missing" ? [] : (found[type] ?? []);
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(found === "missing" ? 0x8183 : 0x8180, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(values.length, 6);
    const records = values.map((value) => {
      const data =
        type === "A"
          ? Buffer.from(value.split(".").map(Number))
          : Buffer.from(value.split(":").flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16)]));
      const head = Buffer.alloc(12);
      head.writeUInt16BE(0xc00c, 0);
      head.writeUInt16BE(type === "A" ? 1 : 28, 2);
      head.writeUInt16BE(1, 4);
      head.writeUInt16BE(data.length, 10);
      return Buffer.concat([head, data]);
    });
    socket.send(Buffer.concat([header, question, ...records]), from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  return {
    address: `127.0.0.1:${(socket.address() as AddressInfo).port}`,
    asked,
    close: () => new Promise((resolve) => socket.close(() => resolve())),
  };
}
