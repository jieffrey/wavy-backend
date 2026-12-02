// Abstraksi provider WhatsApp. Pilih lewat env WHATSAPP_PROVIDER:
//   log (default)  — pesan dicetak ke console (+ dicatat di whatsapp_logs oleh pemanggil), untuk demo tanpa token
//   fonnte         — WA gateway Indonesia https://fonnte.com, butuh FONNTE_TOKEN. Token kosong -> kembali ke log.
// sendWhatsApp tidak pernah melempar: hasil gagal dikembalikan sebagai { ok: false, error }.

export type WhatsAppResult = { ok: true; ref?: string | null } | { ok: false; error: string };

export interface WhatsAppProvider {
  readonly name: "fonnte" | "log";
  sendWhatsApp(to: string, message: string): Promise<WhatsAppResult>;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

export const logProvider: WhatsAppProvider = {
  name: "log",
  async sendWhatsApp(to, message) {
    console.log(`[whatsapp:log] ke ${to}\n${message}\n---`);
    return { ok: true, ref: null };
  },
};

export const fonnteProvider = (token: string, fetchImpl: typeof fetch = fetch): WhatsAppProvider => ({
  name: "fonnte",
  async sendWhatsApp(to, message) {
    try {
      const body = new FormData();
      body.set("target", to);
      body.set("message", message);
      body.set("countryCode", "62");
      const res = await fetchImpl("https://api.fonnte.com/send", {
        method: "POST",
        headers: { Authorization: token },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { status?: boolean; reason?: string; id?: unknown };
      if (!res.ok || json.status !== true) return { ok: false, error: `fonnte ${res.status}: ${json.reason ?? "unknown error"}`.slice(0, 500) };
      const id = Array.isArray(json.id) ? json.id[0] : json.id;
      return { ok: true, ref: id === undefined || id === null ? null : String(id) };
    } catch (e) {
      return { ok: false, error: `fonnte: ${errText(e)}` };
    }
  },
});

let warned = false;
// bisa diganti di test
export const whatsapp = {
  provider(): WhatsAppProvider {
    if (process.env.WHATSAPP_PROVIDER === "fonnte") {
      const token = process.env.FONNTE_TOKEN ?? "";
      if (token) return fonnteProvider(token);
      if (!warned) console.warn("[wavy] WHATSAPP_PROVIDER=fonnte tapi FONNTE_TOKEN kosong: pesan WA hanya dicatat (log).");
      warned = true;
    }
    return logProvider;
  },
};
