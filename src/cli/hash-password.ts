import { hashApiToken, hashPassword, randomToken } from "../crypto.js";

const args = process.argv.slice(2);
const tokenMode = args.includes("--token") || args.includes("--api-token");
const password = args.find((a) => !a.startsWith("-"));

if (tokenMode) {
  const token = password && password.length >= 24 ? password : randomToken();
  process.stdout.write(`token: ${token}\n`);
  process.stdout.write(`hash:  ${hashApiToken(token)}\n`);
  process.stdout.write(
    "Store the hash in users.<id>.apiTokenHashes. Keep the token secret.\n",
  );
  process.exit(0);
}

if (!password) {
  process.stderr.write(`Usage:
  npm run hash-password -- <password>
  npm run hash-password -- --token           # generate a static API token + hash
  npm run hash-password -- --token <token>   # hash an existing high-entropy token
`);
  process.exit(1);
}

const hash = await hashPassword(password);
process.stdout.write(`${hash}\n`);
