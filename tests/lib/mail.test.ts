import { describe, it, expect, vi, beforeEach } from "vitest";

const fail = vi.fn();
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: (...a: unknown[]) => fail(...a) }) } }));

import { sendMail, MailError } from "@/lib/mail";

const mail = { to: ["a@x.com"], subject: "s", html: "<p>h</p>", text: "t" };

async function errorFor(err: object): Promise<MailError> {
  fail.mockRejectedValueOnce(Object.assign(new Error("boom"), err));
  try {
    await sendMail(mail);
  } catch (e) {
    return e as MailError;
  }
  throw new Error("expected a failure");
}

describe("sendMail failures: sent again only when surely not delivered", () => {
  beforeEach(() => {
    process.env.SMTP_USER = "sender@example.com";
    process.env.SMTP_PASS = "abcd efgh ijkl mnop";
  });

  it("a line that drops after the message went over may have delivered it: never retried", async () => {
    const e = await errorFor({ code: "ETIMEDOUT", command: "DATA" });
    expect(e.maybeSent).toBe(true);
    expect(e.retry).toBe(false);
    const e2 = await errorFor({ code: "ECONNECTION" });
    expect(e2.maybeSent).toBe(true);
  });

  it("failing before the message (connect, sign in, recipients) is retried", async () => {
    const e = await errorFor({ code: "ETIMEDOUT", command: "CONN" });
    expect(e.maybeSent).toBe(false);
    expect(e.retry).toBe(true);
    expect((await errorFor({ code: "EENVELOPE", command: "RCPT TO" })).maybeSent).toBe(false);
  });

  it("a server answer is final: 4xx retried, 5xx and a refused sign-in not", async () => {
    expect((await errorFor({ responseCode: 451, command: "DATA" })).retry).toBe(true);
    const hard = await errorFor({ responseCode: 550, command: "DATA" });
    expect(hard.retry).toBe(false);
    expect(hard.maybeSent).toBe(false);
    expect((await errorFor({ code: "EAUTH", responseCode: 535 })).retry).toBe(false);
  });
});
