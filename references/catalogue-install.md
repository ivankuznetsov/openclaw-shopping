# Install the Shopping bundle

Shopping ships as a ClawHub `bundle-plugin` with one OpenClaw skill. Installation makes the skill, its SQLite CLI, its references and the live verification scripts available to the agent. The agent invokes the bundled CLI using Node 22.5 or newer. Public product pages can be checked with the agent’s web tools. To use Shopify catalogue or checkout features, configure the external Shop skill and its account separately. Price watches, delivery polling and return reminders each require a user request.

## Try the package from source

From the repository root, make the same archive used for the catalogue and review its contents. The path printed by `npm pack` is relative to `$package_dir`.

```sh
package_dir=$(mktemp -d)
archive="$package_dir/$(npm pack --ignore-scripts --silent --pack-destination "$package_dir")"
tar -tzf "$archive"
```

Install the reviewed local archive with the OpenClaw CLI used by your gateway. The flags acknowledge local-source trust and the bundle's requested skill capability. This command changes the selected OpenClaw profile.

```sh
openclaw plugins install "$archive" --force --accept-capabilities
openclaw plugins inspect openclaw-shopping --json
openclaw skills info openclaw-shopping --agent main --json
```

The inspection should show `plugin.format` equal to `bundle`, `plugin.bundleFormat` equal to `codex`, and `skills` as its sole bundle capability. Check that the target agent reports `eligible: true` and `modelVisible: true`. Open a fresh chat and try “Save a pair of noise-cancelling headphones under £150.” To exercise the installed gateway and your private Telegram chat, follow the [live verification guide](live-verification.md).

When Shopping and Shop are installed together, Shopping renders chat cards and
Shop supplies the catalogue and carts. Check `shop --version` using the
running gateway’s executable path. An interactive shell can have access to a
different Node installation.

If the agent keeps sending plain product photos, use the private Telegram
chat’s existing `channels.telegram.direct.<chat-id>.systemPrompt` to direct
shopping replies to the Shopping skill. Keep any instructions already there.
For example, “For shopping recommendations and price questions, send the
openclaw-shopping recommendation card in this private chat. Use Shop for the
catalogue and cart. For save, view and prepare-to-share actions, use the Shopping list helper in this private chat. After native delivery, return NO_REPLY.” Once Telegram
applies the configuration, ask an ordinary shopping question and inspect the
first reply. The acceptance check exercises a real button tap.

## Check a clean installation

Run the package check from a source checkout with Node, npm, OpenClaw and jq on your path.

```sh
sh test/catalogue-bundle.sh
```

This packs the current tree, installs it into a temporary OpenClaw profile and checks that the agent sees the skill. It verifies that the catalogue icon ships at `assets/icon.png` within ClawHub’s 512 KiB limit. It runs the CLI from OpenClaw's reported skill directory with only Node on its executable path. It saves headphones with a £150 maximum, reads them back from the same temporary database in a second process and removes the profile when finished. Supply the absolute gateway executable when it differs from your shell's, for example `sh test/catalogue-bundle.sh /absolute/path/to/node /absolute/path/to/openclaw/dist/index.js`.

## Preview the catalogue submission

Use the ClawHub CLI and an OpenClaw source checkout. Set `OPENCLAW_SOURCE` to the checkout that matches the gateway, then validate and preview the archive built above. Run this against the commit you intend to submit so the source SHA identifies its contents.

```sh
mkdir "$package_dir/unpacked"
tar -xzf "$archive" -C "$package_dir/unpacked" --strip-components=1
clawhub package validate "$package_dir/unpacked" \
  --openclaw "$OPENCLAW_SOURCE" --out "$package_dir/validation" --json
clawhub package publish "$archive" --family bundle-plugin \
  --source-repo ivankuznetsov/openclaw-shopping \
  --source-commit "$(git rev-parse HEAD)" --dry-run --json
```

The preview should identify `openclaw-shopping`, display name `Shopping`, the package version and family `bundle-plugin`. The dry run uploads nothing. Public listing also requires submitting the reviewed artifact and passing ClawHub's publication checks. [ClawHub publishing](https://docs.openclaw.ai/clawhub/publishing) · [OpenClaw bundle plugins](https://docs.openclaw.ai/plugins/bundles)
