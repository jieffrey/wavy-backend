import nodemailer from "nodemailer";
import type { SendMailOptions } from "nodemailer";

const smtpPort = Number(process.env.SMTP_PORT) || 587;
const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: smtpPort,
  // 465 = TLS langsung; 587 = STARTTLS. Sebelumnya selalu false, jadi port 465 tidak bisa dipakai.
  secure: smtpPort === 465,
  // jangan biarkan request OTP menggantung lama saat SMTP tidak bisa dijangkau
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// Satu pintu pengiriman email. Test mengganti mailer.send supaya tidak menyentuh SMTP.
// Hasil { logged: true } = tidak dikirim lewat SMTP, isinya dicetak ke console (mode lokal DEV_EMAIL_LOG).
export type MailResult = { logged: boolean };
export const mailer = {
  send: (options: SendMailOptions): Promise<MailResult> => sendOrLog(options),
};

const printEmail = (reason: string, options: SendMailOptions) =>
  console.warn(
    `\n[DEV_EMAIL_LOG] ${reason}; email TIDAK terkirim, isinya:\n` +
      `  to: ${options.to}\n  subject: ${options.subject}\n  ${String(options.text).replace(/\n/g, "\n  ")}\n`,
  );

// Khusus lokal: DEV_EMAIL_LOG=true ->
//   - SMTP_HOST belum di-set: email dicetak ke terminal backend (tidak dicoba kirim)
//   - SMTP gagal (mis. jaringan memblokir port 587/465): isi email juga dicetak
// supaya kode OTP/verifikasi & email pesanan tetap bisa dilihat. Jangan diaktifkan di production.
// Tanpa DEV_EMAIL_LOG, SMTP yang belum di-set / gagal = error (pemanggil yang memutuskan: OTP gagal, email pesanan dicatat failed).
export async function sendOrLog(options: SendMailOptions): Promise<MailResult> {
  const devLog = process.env.DEV_EMAIL_LOG === "true";
  if (!process.env.SMTP_HOST) {
    if (!devLog) throw new Error("SMTP is not configured (set SMTP_HOST, or DEV_EMAIL_LOG=true for local)");
    printEmail("SMTP_HOST belum di-set", options);
    return { logged: true };
  }
  try {
    await transport.sendMail(options);
    return { logged: false };
  } catch (e) {
    if (!devLog) throw e;
    printEmail(`SMTP gagal (${(e as Error).message})`, options);
    return { logged: true };
  }
}

export async function sendOtpEmail(to: string, code: string) {
  await mailer.send({
    from: process.env.SMTP_FROM,
    to,
    subject: "Kode OTP Wavy Anda",
    text: `Kode OTP Anda: ${code}\nKode berlaku selama 5 menit. Jangan bagikan kode ini kepada siapa pun.`,
  });
}

const webUrl = () => process.env.WEB_URL || "http://localhost:3000";

export async function sendOrganizerVerificationEmail(to: string, code: string, name: string) {
  await mailer.send({
    from: process.env.SMTP_FROM,
    to,
    subject: "Verifikasi email pendaftaran EO Wavy",
    text:
      `Halo ${name},\n\nKode verifikasi email Anda: ${code}\nKode berlaku 10 menit.\n\n` +
      `Setelah email terverifikasi, tim Wavy meninjau pengajuan kerja sama Anda dan mengabarkan hasilnya lewat email.`,
  });
}

export type OrganizerDecision = "approved" | "rejected" | "suspended" | "unsuspended";

export async function sendOrganizerDecisionEmail(to: string, name: string, decision: OrganizerDecision, reason = "") {
  const login = `${webUrl()}/creator/login`;
  const content: Record<OrganizerDecision, { subject: string; text: string }> = {
    approved: {
      subject: "Pengajuan EO Wavy disetujui",
      text: `Halo ${name},\n\nPengajuan kerja sama Anda disetujui. Masuk ke Backstage Wavy: ${login}`,
    },
    rejected: {
      subject: "Pengajuan EO Wavy belum disetujui",
      text: `Halo ${name},\n\nPengajuan kerja sama Anda belum disetujui.\nAlasan: ${reason}\n\nAnda dapat mendaftar ulang setelah melengkapi data.`,
    },
    suspended: {
      subject: "Akun EO Wavy ditangguhkan",
      text: `Halo ${name},\n\nAkun EO Anda ditangguhkan dan tidak bisa masuk Backstage.\nAlasan: ${reason}\n\nHubungi admin Wavy untuk informasi lebih lanjut.`,
    },
    unsuspended: {
      subject: "Akun EO Wavy aktif kembali",
      text: `Halo ${name},\n\nAkun EO Anda aktif kembali. Masuk ke Backstage Wavy: ${login}`,
    },
  };
  await mailer.send({ from: process.env.SMTP_FROM, to, ...content[decision] });
}
