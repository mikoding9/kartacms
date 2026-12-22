import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMailer, describeMailError } from "./mailer.js";
import { escapeHtml, inviteMail, resetMail, utcDate } from "./templates.js";

const EXPIRES = new Date("2026-12-29T14:05:30Z");
const URL_ = "http://localhost:5173/invite/abc";

describe("templates (D-120)", () => {
  it("writes the invite: who invited, the link, the expiry, the disclaimer", () => {
    const mail = inviteMail({ invitedBy: "Ada", url: URL_, expiresAt: EXPIRES });
    expect(mail.subject).toBe("You're invited to Karta");
    expect(mail.text).toContain("Ada invited you to Karta.");
    expect(mail.text).toContain(URL_);
    expect(mail.text).toContain("The link works once and expires on 2026-12-29 14:05 UTC.");
    expect(mail.text).toContain("If you didn't expect this, ignore this email.");
    expect(mail.html).toContain(`href="${URL_}"`);
    // Asked for by the user themselves: nobody to name.
    expect(inviteMail({ url: URL_, expiresAt: EXPIRES }).text).toContain(
      "You're invited to Karta.",
    );
  });

  it("writes the reset", () => {
    const url = "http://localhost:5173/reset-password/xyz";
    const mail = resetMail({ url, expiresAt: EXPIRES });
    expect(mail.subject).toBe("Reset your Karta password");
    expect(mail.text).toContain(url);
    expect(mail.text).toContain("expires on 2026-12-29 14:05 UTC");
    expect(mail.text).toContain(
      "If you didn't ask for this, ignore this email; your password stays the same.",
    );
    expect(mail.html).toContain(`href="${url}"`);
  });

  it("escapes every value in the HTML", () => {
    const mail = inviteMail({
      invitedBy: `<script>alert("x")</script>`,
      url: `http://h/invite/a"onmouseover="x`,
      expiresAt: EXPIRES,
    });
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(mail.html).not.toContain(`a"onmouseover`);
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
    expect(utcDate(EXPIRES)).toBe("2026-12-29 14:05 UTC");
  });
});

describe("describeMailError", () => {
  it("gives a short reason without credentials", () => {
    expect(describeMailError(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe(
      "Connection timed out",
    );
    expect(describeMailError(new Error("connect ECONNREFUSED 127.0.0.1:1"))).toBe(
      "Connection refused",
    );
    expect(describeMailError(new Error("getaddrinfo ENOTFOUND nowhere.test"))).toBe(
      "The mail server's host name was not found",
    );
    const auth = Object.assign(new Error("Invalid login: 535 bad for bob / s3cret"), {
      code: "EAUTH",
      response: "535 5.7.8 Authentication failed for bob\r\n",
    });
    expect(describeMailError(auth, ["bob", "s3cret"])).toBe(
      "535 5.7.8 Authentication failed for ***",
    );
    expect(describeMailError(new Error("x".repeat(500))).length).toBeLessThanOrEqual(200);
    expect(describeMailError(undefined)).toBe("Sending failed");
  });
});

/** A minimal SMTP server: accepts AUTH PLAIN for user/pass, or refuses it; records messages. */
function smtpStub(behaviour: "accept" | "refuse-auth" | "silent") {
  const messages: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (behaviour === "silent") return; // Never greets.
    socket.write("220 stub ESMTP\r\n");
    let data = false;
    let body = "";
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let i = buffer.indexOf("\r\n");
      while (i >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (data) {
          if (line === ".") {
            data = false;
            messages.push(body);
            body = "";
            socket.write("250 OK queued\r\n");
          } else body += `${line}\n`;
        } else if (/^EHLO/i.test(line)) {
          socket.write("250-stub\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (/^AUTH/i.test(line)) {
          socket.write(
            behaviour === "accept"
              ? "235 2.7.0 Authentication successful\r\n"
              : "535 5.7.8 Authentication credentials invalid\r\n",
          );
        } else if (/^DATA/i.test(line)) {
          data = true;
          socket.write("354 go ahead\r\n");
        } else if (/^QUIT/i.test(line)) {
          socket.end("221 bye\r\n");
        } else socket.write("250 OK\r\n");
        i = buffer.indexOf("\r\n");
      }
    });
  });
  return {
    messages,
    async listen(): Promise<number> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return (server.address() as { port: number }).port;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        (server as Server).close(() => resolve());
      }),
  };
}

describe("createMailer", () => {
  let stub: ReturnType<typeof smtpStub> | undefined;
  afterEach(async () => {
    await stub?.close();
    stub = undefined;
  });

  it("is null when email is off", () => {
    expect(createMailer(undefined)).toBeNull();
  });

  it("sends through SMTP, with the sender from the settings", async () => {
    stub = smtpStub("accept");
    const port = await stub.listen();
    const mailer = createMailer({
      smtpUrl: `smtp://user:pass@127.0.0.1:${port}?ignoreTLS=true`,
      from: "Karta <karta@localhost>",
    });
    const mail = inviteMail({ invitedBy: "Ada", url: URL_, expiresAt: EXPIRES });
    await mailer?.send({ to: "bob@example.test", ...mail });
    expect(stub.messages).toHaveLength(1);
    const raw = stub.messages[0] ?? "";
    expect(raw).toMatch(/^From: Karta <karta@localhost>$/m);
    expect(raw).toMatch(/^To: bob@example.test$/m);
    expect(raw).toMatch(/^Subject: You're invited to Karta$/m);
    expect(raw).toContain("text/html");
  });

  it("rejects with the server's answer, without the password", async () => {
    stub = smtpStub("refuse-auth");
    const port = await stub.listen();
    const mailer = createMailer({
      smtpUrl: `smtp://karta-user:sup3r-s3cret@127.0.0.1:${port}?ignoreTLS=true`,
      from: "karta@localhost",
    });
    const error = await mailer
      ?.send({ to: "bob@example.test", subject: "s", text: "t", html: "h" })
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("535 5.7.8 Authentication credentials invalid");
    expect((error as Error).message).not.toContain("sup3r-s3cret");
  });

  it("times out on a server that never answers", async () => {
    stub = smtpStub("silent");
    const port = await stub.listen();
    const mailer = createMailer(
      { smtpUrl: `smtp://127.0.0.1:${port}`, from: "karta@localhost" },
      { timeoutMs: 200 },
    );
    const error = await mailer
      ?.send({ to: "bob@example.test", subject: "s", text: "t", html: "h" })
      .catch((e: Error) => e);
    expect((error as Error).message).toBe("Connection timed out");
  });

  it("says so when nothing listens", async () => {
    stub = smtpStub("accept");
    const port = await stub.listen();
    await stub.close();
    stub = undefined;
    const mailer = createMailer({ smtpUrl: `smtp://127.0.0.1:${port}`, from: "karta@localhost" });
    const error = await mailer
      ?.send({ to: "bob@example.test", subject: "s", text: "t", html: "h" })
      .catch((e: Error) => e);
    expect((error as Error).message).toBe("Connection refused");
  });
});
