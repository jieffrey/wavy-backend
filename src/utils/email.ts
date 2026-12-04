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
export const mailer = {
  send: (options: SendMailOptions) => sendOrLog(options),
};

// Khusus lokal: DEV_EMAIL_LOG=true -> kalau SMTP gagal (mis. jaringan memblokir port 587/465),
// isi email ditulis ke terminal backend supaya kode OTP/verifikasi tetap bisa dipakai.
// Jangan diaktifkan di production.
async function sendOrLog(options: SendMailOptions) {
  try {
    return await transport.sendMail(options);
  } catch (e) {
    if (process.env.DEV_EMAIL_LOG !== "true") throw e;
    console.warn(
      `\n[DEV_EMAIL_LOG] SMTP gagal (${(e as Error).message}); email TIDAK terkirim, isinya:\n` +
        `  to: ${options.to}\n  subject: ${options.subject}\n  ${String(options.text).replace(/\n/g, "\n  ")}\n`,
    );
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
