import webpush from "web-push";

const KEYCHAIN_COMMANDS = [
  "security add-generic-password -s pathfit-vapid-public -a owner -U -w",
  "security add-generic-password -s pathfit-vapid-private -a owner -U -w",
] as const;

function main(): void {
  const args = process.argv.slice(2);
  const jsonMode = args.includes("--json");
  const unknownArgs = args.filter((arg) => arg !== "--json");

  if (unknownArgs.length > 0) {
    console.error("Usage: tsx scripts/generate-vapid.ts [--json]");
    process.exit(1);
  }

  const keys = webpush.generateVAPIDKeys();

  if (jsonMode) {
    process.stdout.write(
      `${JSON.stringify(
        {
          publicKey: keys.publicKey,
          privateKey: keys.privateKey,
          keychainCommands: KEYCHAIN_COMMANDS,
        },
        null,
        2
      )}\n`
    );
    return;
  }

  process.stdout.write(
    [
      "PathFit VAPID keypair generated (P-256, URL-safe base64).",
      "Do NOT commit these keys or store them in a repo .env file.",
      "",
      `Public key:  ${keys.publicKey}`,
      `Private key: ${keys.privateKey}`,
      "",
      "Store in macOS Keychain using interactive -w prompts (keeps secrets out of shell history & argv):",
      `  ${KEYCHAIN_COMMANDS[0]}`,
      "  # Paste the Public key when prompted",
      `  ${KEYCHAIN_COMMANDS[1]}`,
      "  # Paste the Private key when prompted",
      "",
      "Non-secret config to set in your launchd plist:",
      "  PATHFIT_NOTIFIER=webpush",
      "  VAPID_SUBJECT=mailto:owner@example.com  # replace with your contact URI",
      "",
    ].join("\n")
  );
}

main();
