/**
 * Encryption of provider logins before they go to the store.
 *
 * A sealed value is useless without the key, thus a copy of the database does
 * not give the logins. The key comes from a key source: a variable for local
 * runs and tests, a Key Vault secret in Azure.
 */

export interface Sealer {
  seal(plain: string, context: string): Promise<string>;
  open(sealed: string, context: string): Promise<string>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * AES-256-GCM. The context (for example "user/provider") is authenticated
 * data, thus a sealed value does not open in the row of a different user.
 */
export class AesSealer implements Sealer {
  private constructor(private readonly key: CryptoKey) {}

  /** The key is 32 bytes as base64. */
  static async fromBase64(keyBase64: string): Promise<AesSealer> {
    const raw = Buffer.from(keyBase64, "base64");
    if (raw.length !== 32) throw new Error("the seal key must be 32 bytes as base64");
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    return new AesSealer(key);
  }

  static newKey(): string {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  }

  async seal(plain: string, context: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      this.key,
      encoder.encode(plain),
    );
    return `v1.${Buffer.from(iv).toString("base64")}.${Buffer.from(data).toString("base64")}`;
  }

  async open(sealed: string, context: string): Promise<string> {
    const [version, iv, data] = sealed.split(".");
    if (version !== "v1" || !iv || !data) throw new Error("the sealed value has an unknown format");
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: Buffer.from(iv, "base64"), additionalData: encoder.encode(context) },
      this.key,
      Buffer.from(data, "base64"),
    );
    return decoder.decode(plain);
  }
}
