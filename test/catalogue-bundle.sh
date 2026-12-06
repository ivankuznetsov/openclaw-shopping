#!/bin/sh
# Run from a source checkout. An optional absolute command can select the Gateway's build.
set -eu
for tool in jq npm node; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing required tool: $tool" >&2; exit 2; }
done
if [ "$#" -eq 0 ]; then
  oc=$(command -v openclaw) || { echo "openclaw not found on PATH; pass an explicit OpenClaw command." >&2; exit 2; }
  set -- "$oc"
fi
project=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cd "$project"
npm pack --ignore-scripts --json --pack-destination "$scratch" > "$scratch/pack.json"
archive="$scratch/$(jq -er '.[0].filename' "$scratch/pack.json")"
version=$(jq -er '.[0].version' "$scratch/pack.json")
jq -e '.[0].files | map(.path) | all(test("(^|/)(\\.git|\\.hive-state|wiki|test|node_modules)(/|$)|\\.(sqlite3?|db|tgz)(-|$)") | not)' "$scratch/pack.json" > /dev/null

# Only node is exposed to the subprocess; neither the live configuration nor a global wants is visible.
mkdir -p "$scratch/bin" "$scratch/home"
ln -s "$(command -v node)" "$scratch/bin/node"
cd "$scratch"
isolated() {
  env -i PATH="$scratch/bin" HOME="$scratch/home" OPENCLAW_HOME="$scratch/home" \
    OPENCLAW_STATE_DIR="$scratch/state" OPENCLAW_CONFIG_PATH="$scratch/home/openclaw.json" \
    XDG_DATA_HOME="$scratch/data" XDG_CONFIG_HOME="$scratch/config" XDG_CACHE_HOME="$scratch/cache" "$@"
}
isolated "$@" plugins install "$archive" --force --accept-capabilities
isolated "$@" plugins inspect openclaw-shopping --json > plugin.json
jq -e --arg version "$version" '.plugin | .status == "loaded" and .format == "bundle" and .bundleFormat == "codex" and .version == $version' plugin.json > /dev/null
jq -e '.bundleCapabilities == ["skills"] and .diagnostics == []' plugin.json > /dev/null

isolated "$@" skills info openclaw-shopping --agent main --json > skill.json
skill_dir=$(jq -er 'select(.eligible and .modelVisible and .requirements.bins == ["node"]) | .baseDir' skill.json)
installed_dir=$(jq -er '.plugin.source' plugin.json)
test "$(cd "$skill_dir" && pwd -P)" = "$(cd "$installed_dir" && pwd -P)"
isolated node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const icon = readFileSync(process.argv[1]);
  if (icon.length > 512 * 1024 || icon.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") process.exit(1);
' "$skill_dir/assets/icon.png"
test -f "$skill_dir/references/private-terms-digest.mjs"
test -f "$skill_dir/references/live-verification.md"
test -f "$skill_dir/examples/product-card.json"
test -f "$skill_dir/examples/live-telegram.json"
isolated node "$skill_dir/scripts/verify-product-cards.mjs" --help > /dev/null 2>&1
test -f "$skill_dir/scripts/verify-local-gateway.mjs"
isolated node "$skill_dir/scripts/todero-list.mjs" shopping > empty-todero.json
jq -e '.ok == false and .message == "Your shopping list is empty."' empty-todero.json > /dev/null
test -f "$skill_dir/scripts/telegram-export-evidence.mjs"
# This also resolves the export evidence module in the installed package.
isolated node "$skill_dir/scripts/verify-local-telegram.mjs" plan --run 0123456789ab > plan.json
jq -e '.run == "0123456789ab"' plan.json > /dev/null
isolated node "$skill_dir/bin/wants.mjs" --db "$scratch/demo.sqlite3" item add "Catalogue headphones" \
  --budget-kind firm_max --budget-amount 150 --budget-currency GBP > save.json
isolated node "$skill_dir/bin/wants.mjs" --db "$scratch/demo.sqlite3" item list > recall.json
jq -e --slurpfile save save.json '
  .ok and (.data.items | length == 1) and .data.items[0] == $save[0].data.item
  and .data.items[0].title == "Catalogue headphones"
  and .data.items[0].budget == {"amount":"150.00","currency":"GBP","kind":"firm_max"}
' recall.json > /dev/null
echo "Verified openclaw-shopping $version: installed bundle, agent-visible skill and saved £150 wishlist item."
