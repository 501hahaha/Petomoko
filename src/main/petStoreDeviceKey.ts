import { spawn } from "node:child_process";
import { join } from "node:path";
import { decodeProtectedBase64, parsePetStoreDevicePublicKey, petStoreProtectedHash, type PetStoreDevicePublicKey } from "./petStoreProtectedBundle";

export interface PetStoreDeviceKey {
  publicKey(): Promise<PetStoreDevicePublicKey>;
  prove(message: Buffer): Promise<Buffer>;
  unwrap(wrappedKey: string): Promise<Buffer>;
}

// Windows owns the private key. Only the public key, a signature or the unwrapped
// content key crosses this private stdin/stdout channel. Never use command arguments for the key.
const CNG_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$inputRecord = [Console]::In.ReadToEnd() | ConvertFrom-Json
$providers = @('Microsoft Platform Crypto Provider', 'Microsoft Software Key Storage Provider')
$key = $null
try {
  foreach ($providerName in $providers) {
    $provider = [System.Security.Cryptography.CngProvider]::new($providerName)
    try {
      if ([System.Security.Cryptography.CngKey]::Exists($inputRecord.name, $provider)) {
        $key = [System.Security.Cryptography.CngKey]::Open($inputRecord.name, $provider)
        break
      }
    } catch {}
  }
  if ($null -eq $key -and $inputRecord.operation -eq 'public') {
    foreach ($providerName in $providers) {
      try {
        $parameters = [System.Security.Cryptography.CngKeyCreationParameters]::new()
        $parameters.Provider = [System.Security.Cryptography.CngProvider]::new($providerName)
        $parameters.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None
        $parameters.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Signing -bor [System.Security.Cryptography.CngKeyUsages]::Decryption
        $parameters.Parameters.Add([System.Security.Cryptography.CngProperty]::new('Length', [BitConverter]::GetBytes([int]2048), [System.Security.Cryptography.CngPropertyOptions]::None))
        $key = [System.Security.Cryptography.CngKey]::Create([System.Security.Cryptography.CngAlgorithm]::Rsa, $inputRecord.name, $parameters)
        break
      } catch {}
    }
  }
  if ($null -eq $key -or $key.ExportPolicy -ne [System.Security.Cryptography.CngExportPolicies]::None) { exit 2 }
  $rsa = [System.Security.Cryptography.RSACng]::new($key)
  try {
    switch ($inputRecord.operation) {
      'public' {
        $public = $rsa.ExportParameters($false)
        $n = [Convert]::ToBase64String($public.Modulus).TrimEnd('=').Replace('+','-').Replace('/','_')
        $e = [Convert]::ToBase64String($public.Exponent).TrimEnd('=').Replace('+','-').Replace('/','_')
        [Console]::Write((@{kty='RSA';n=$n;e=$e} | ConvertTo-Json -Compress))
      }
      'proof' {
        $signature = $rsa.SignData([Convert]::FromBase64String($inputRecord.data), [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
        [Console]::Write([Convert]::ToBase64String($signature))
      }
      'unwrap' {
        $clear = $rsa.Decrypt([Convert]::FromBase64String($inputRecord.data), [System.Security.Cryptography.RSAEncryptionPadding]::OaepSHA256)
        try { [Console]::Write([Convert]::ToBase64String($clear)) }
        finally { [Array]::Clear($clear, 0, $clear.Length) }
      }
      default { exit 2 }
    }
  } finally { $rsa.Dispose() }
} catch { exit 2 }
finally { if ($null -ne $key) { $key.Dispose() } }
`;

export class WindowsPetStoreDeviceKey implements PetStoreDeviceKey {
  private readonly name: string;
  private identity?: Promise<PetStoreDevicePublicKey>;

  constructor(profile: string) {
    this.name = `PenguinDesktopPet-Playback-${petStoreProtectedHash(profile.toLowerCase()).slice(0, 32)}`;
  }

  private run(operation: "public" | "proof" | "unwrap", data?: Buffer): Promise<Buffer> {
    if (process.platform !== "win32" || !process.env.SystemRoot) return Promise.reject(new Error("protected-device-unavailable"));
    const executable = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const command = Buffer.from(CNG_SCRIPT, "utf16le").toString("base64");
    return new Promise((resolve, reject) => {
      const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command], {
        windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      const failed = () => reject(new Error("protected-device-unavailable"));
      const timer = setTimeout(() => { child.kill(); failed(); }, 10_000);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2048) child.kill();
        else chunks.push(chunk);
      });
      child.once("error", failed);
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || size === 0 || size > 2048) return failed();
        resolve(Buffer.concat(chunks));
      });
      child.stdin.on("error", failed);
      child.stdin.end(JSON.stringify({ name: this.name, operation, data: data?.toString("base64") }));
    });
  }

  publicKey(): Promise<PetStoreDevicePublicKey> {
    return this.identity ??= this.run("public").then((bytes) => {
      const result = JSON.parse(bytes.toString("ascii")) as PetStoreDevicePublicKey;
      if (!parsePetStoreDevicePublicKey(result)) throw new Error("protected-device-unavailable");
      return result;
    }).catch((error) => { this.identity = undefined; throw error; });
  }

  async prove(message: Buffer): Promise<Buffer> {
    await this.publicKey();
    const signature = Buffer.from((await this.run("proof", message)).toString("ascii"), "base64");
    if (signature.length !== 256) throw new Error("protected-device-unavailable");
    return signature;
  }

  async unwrap(wrappedKey: string): Promise<Buffer> {
    const envelope = decodeProtectedBase64(wrappedKey, 256);
    if (!envelope) throw new Error("protected-device-unavailable");
    const response = await this.run("unwrap", envelope);
    try {
      const key = Buffer.from(response.toString("ascii"), "base64");
      if (key.length !== 32) throw new Error("protected-device-unavailable");
      return key;
    } finally { response.fill(0); }
  }
}
