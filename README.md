# Claude Code on your phone

Walk away from Claude Code. When it needs your permission, your phone asks: **Allow** or **Deny**. When it is done, your
phone says so.

One shell script, for macOS and Linux, that needs `curl` and `jq`.

## Set up

1. Make a source at [pushme.party/app/sources](https://pushme.party/app/sources) that points to you. Not to a party: everyone
   who gets the question can tap Allow.

2. Save its token on this computer, and put the script with your other hooks:

   ```sh
   mkdir -p ~/.claude/hooks ~/.config/pushme-party
   printf 'Token: '; read -rs token
   (umask 077; jq -n --arg token "$token" '{$token}' > ~/.config/pushme-party/config.json)
   curl -fsSL -o ~/.claude/hooks/pushme-claude.sh https://pushme.party/integrations/claude-code/pushme-claude.sh
   chmod +x ~/.claude/hooks/pushme-claude.sh
   ```

3. Tell Claude Code about it. This adds the hooks in [settings.json](settings.json) to your own settings, and keeps the
   hooks that are there already:

   ```sh
   [ -f ~/.claude/settings.json ] || echo '{}' > ~/.claude/settings.json
   merged=$(curl -fsSL https://raw.githubusercontent.com/pushme-party/claude-code/main/settings.json |
     jq -s 'if length == 2 then reduce (.[1].hooks | to_entries[]) as $new (.[0]; .hooks[$new.key] += $new.value) else error("the hooks did not arrive") end' ~/.claude/settings.json /dev/stdin) &&
     printf '%s\n' "$merged" > ~/.claude/settings.json
   ```

To try it, ask Claude to run `touch hello.txt`, and leave its question alone for a few seconds.

## What it does

- **At the keyboard, nothing changes.** Only when nobody has answered a prompt for about six seconds does your phone get
  the question, with the exact command. The prompt in the terminal stays open, and the first answer counts.
- **Nobody taps?** The question leaves your phone after five minutes, and the terminal is still waiting for you.
- **Something goes wrong?** No connection, no token, an answer it does not know: then it decides nothing, and you have
  Claude Code's own prompt, as if this were not there. It never allows anything by itself.
- **A command too long to read on a phone** comes without buttons, so that you never allow what you have not seen. So do
  Claude's own questions and plans: you are told, and answer in the terminal.
- **Done** is only pushed when Claude worked for a minute or more. It takes the place of the session's last push, so
  they do not pile up.

## Settings

Environment variables, which you can also set under `env` in `~/.claude/settings.json`:

| | | Default |
| --- | --- | --- |
| `PUSHME_TOKEN` | The source's token | None |
| `PUSHME_WAIT` | Seconds a question stays on your phone, up to 300 | `300` |
| `PUSHME_DONE_AFTER` | Seconds of work after which "done" is worth a push | `60` |
| `PUSHME_ASK_NOW` | `1` asks at once, without giving the keyboard a chance | Off |

For `claude -p`, where nobody is at a keyboard, set `PUSHME_ASK_NOW=1`. What you do not allow is denied there.

## Before you use it

- What Claude wants to run, or to write into a file, is sent through pushme.party to your phone. Leave this out of projects
  where that may not happen.
- Allow counts once, for that one command. It adds no rule to Claude Code.
- It keeps two small notes for each session, such as when Claude started, in `~/.cache/pushme-claude`. Only you can open
  that folder.
- Nothing asks your phone about commands that Claude Code runs without asking you.

Tested with Claude Code 2.1.358. `node --test` in this folder runs the tests. MIT licence.
