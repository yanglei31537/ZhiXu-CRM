import assert from "node:assert/strict";
import test from "node:test";
import nodemailer from "nodemailer";
import ExcelJS from "exceljs";
import postcss from "postcss";

test("mail transport retains structured addresses and Unicode multipart MIME without sending externally", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows", disableFileAccess: true, disableUrlAccess: true });
  try {
    const result = await transport.sendMail({
      from: { name: "智序财务中心", address: "sender@example.invalid" }, to: "recipient@example.invalid",
      replyTo: "reply@example.invalid", subject: "客户账单核对测试", text: "仅在内存中生成的测试邮件", html: "<p>仅在内存中生成的测试邮件</p>",
      disableFileAccess: true, disableUrlAccess: true,
    });
    assert.deepEqual(result.envelope, { from: "sender@example.invalid", to: ["recipient@example.invalid"] });
    assert.ok(Buffer.isBuffer(result.message));
    const mime = result.message.toString("utf8");
    assert.match(mime, /Content-Type: multipart\/alternative/);
    assert.match(mime, /Content-Type: text\/plain; charset=utf-8/);
    assert.match(mime, /Content-Type: text\/html; charset=utf-8/);
    assert.match(mime, /Reply-To: reply@example\.invalid/);
    assert.match(mime, /Subject: =\?UTF-8\?/i);
    assert.equal(typeof result.messageId, "string");
  } finally { transport.close(); }
});

test("mail attachment restrictions reject file and URL access before any external I/O", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, disableFileAccess: true, disableUrlAccess: true });
  try {
    const message = { from: "sender@example.invalid", to: "recipient@example.invalid", subject: "Access guard", text: "Validation only", disableFileAccess: true, disableUrlAccess: true };
    await assert.rejects(transport.sendMail({ ...message, attachments: [{ filename: "blocked.txt", path: "C:/not-a-real-zhixu-validation-file.txt" }] }), /file access.*rejected/i);
    await assert.rejects(transport.sendMail({ ...message, attachments: [{ filename: "blocked.txt", href: "http://127.0.0.1:1/not-requested" }] }), /url access.*rejected/i);
  } finally { transport.close(); }
});

test("SMTP constructor still exposes verified TLS options and lifecycle methods without opening a connection", () => {
  const transport = nodemailer.createTransport({ host: "192.0.2.1", port: 465, secure: true, requireTLS: false, ignoreTLS: false,
    connectionTimeout: 1000, greetingTimeout: 1000, socketTimeout: 1000, dnsTimeout: 1000,
    tls: { servername: "smtp.example.invalid", minVersion: "TLSv1.2", rejectUnauthorized: true } });
  try {
    assert.equal(typeof transport.verify, "function"); assert.equal(typeof transport.sendMail, "function");
    assert.equal(transport.options.host, "192.0.2.1");
    assert.deepEqual(transport.options.tls, { servername: "smtp.example.invalid", minVersion: "TLSv1.2", rejectUnauthorized: true });
  } finally { transport.close(); }
});

test("updated archive dependencies preserve Chinese spreadsheet roundtrips in memory", async () => {
  const workbook = new ExcelJS.Workbook(), sheet = workbook.addWorksheet("客户往来");
  sheet.addRow(["客户编码", "客户名称", "业务金额"]); sheet.addRow(["000123", "百诺客户测试", 123.45]);
  const buffer = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook(); await loaded.xlsx.load(buffer);
  assert.deepEqual(loaded.getWorksheet("客户往来").getRow(2).values.slice(1), ["000123", "百诺客户测试", 123.45]);
});

test("patched PostCSS handles the existing build pipeline without loading external source maps", async () => {
  const result = await postcss([]).process(".workspace { display: flex; color: #123456; }", { from: undefined, map: false });
  assert.match(result.css, /display: flex/); assert.match(result.css, /#123456/);
});
