# Set up and run Kage (for coding agents)

You are setting up Kage for the person you work with. Kage lets them tag `@kage` in Slack, and a Claude Code session on this machine does the work and answers in the thread.

Do every step yourself. Ask the person only for the steps marked **Person**, because only a human can click in Slack or in the Claude admin page. When you need them, say exactly what to click, and wait.

Each step ends with a check. Go to the next step only when the check passes.

## Set it up

1. Install Kage. Skip this step if you already ran the install line.
   ```sh
   curl -fsSL https://raw.githubusercontent.com/aloki-alok/kage/main/install.sh | bash
   ```
   Check: it ends with `Coding agent: follow <folder>/CLAUDE.md from step 1`. Run every later command from that folder. If it names a missing tool, install it (macOS: `brew install node`; Claude Code: https://code.claude.com/docs/en/quickstart), then run the line again. If it ends with `Up to date`, Kage is set up already, so go to step 3.

2. **Person:** connect Slack in a terminal window. The tokens must never pass through you: do not ask for them in chat, and if the person pastes one anyway, tell them to regenerate it in Slack. Open the window:
   ```sh
   osascript -e "tell application \"Terminal\" to do script \"cd '$PWD' && ./setup.sh setup\"" -e 'tell application "Terminal" to activate'
   ```
   On Linux, ask them to run `kage setup` in a new terminal. Then tell the person what the window does:
   1. It asks for the name they tag in Slack. Enter keeps `kage`.
   2. It opens Slack with the app filled in and lists the clicks: **Next** and **Create**, an app-level token with the scope `connections:write`, then **Install App > Install to Workspace > Allow**. If Slack says the app needs approval, a workspace admin approves it once.
   3. They paste the three tokens into one hidden prompt, in any order. Kage then starts and waits for Slack.

   Check: ask the person to tell you when the window ends with `Connected to Slack. Tag @<name> in any thread to try it.` If it stops on an error, the line names the fix.

3. Prove it works.
   ```sh
   ./setup.sh doctor
   ```
   Check: the last line is `All good`. Every `FAIL` line names its fix. Do that fix, then run the doctor again. On Linux, if `loginctl show-user "$USER" -p Linger` prints `Linger=no`, ask the person to run `sudo loginctl enable-linger $USER`, so Kage also starts at boot with no login.

4. Tell the person to tag `@<name>` in any Slack thread. They get 🥷 when Kage picks the task up, then 🗡️ for a quick answer, 📜 when Kage waits on their reply, and ⚔️ when the task is done. A message that needed nothing, such as a thanks inside a thread, ends with 👍 in place of the 🥷. Each thread runs in its own Claude Code session.

## Run it

`kage help` lists every command, and `kage help <command>` shows one with an example. Every command exits 0 when done, 1 when refused or failed, 2 on bad usage, and 3 when it needs Kage and Kage is not running. Lists and `config get` take `--json`, and `--jq <filter>` to filter it. `kage doctor` prints the fix for each problem: run the fix, then the doctor again, until `All good`.

- How Kage works, one topic per page: [docs/concepts](docs/concepts/README.md).
- Day-to-day use: [docs/using-kage.md](docs/using-kage.md).
- Every setting with its default: [docs/settings.md](docs/settings.md).

Never run `kage stop` or `kage restart` from inside a Kage session: it would end that session too, so the command refuses. The person runs it in their own terminal.

Settings are in `~/.config/kage/config.json`. The tokens are in `~/.config/kage/secrets.json`, and `~/.config/kage/owner.key` proves a command came from the owner's terminal. Both are mode 600. Never print, copy or commit them.

## Change the code

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change code: how to check a change, the words the code uses, and where each file goes.
