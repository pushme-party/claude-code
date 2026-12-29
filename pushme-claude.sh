#!/bin/bash
# Claude Code on your phone, through https://pushme.party: Allow and Deny buttons when it needs your permission, and a
# push when it is done. The README says how to set it up. Needs bash, curl and jq.
#
# It can only ever pass on a tap. When anything goes wrong, or nobody taps, it says nothing, and Claude Code waits at
# its own prompt as it would without it.
#
#   PUSHME_TOKEN       the token of a source, from https://pushme.party/app/sources
#   PUSHME_WAIT        how many seconds a question stays on your phone. Default 300, which is also the most
#   PUSHME_ASK_NOW     1 asks at once, instead of when nobody at the keyboard answers. For `claude -p`
#   PUSHME_DONE_AFTER  "done" is only pushed when Claude worked at least this many seconds. Default 60

give_up() {
  echo "pushme-claude: $1" >&2
  exit 0
}

# The token, from the environment, or else from the settings of the pushme command line, for people who have it.
read_token() {
  if [ -n "${PUSHME_TOKEN:-}" ]; then
    printf '%s' "$PUSHME_TOKEN"
    return
  fi
  local settings="$HOME/.config"
  [ "$(uname)" = Darwin ] && settings="$HOME/Library/Application Support"
  jq -r '.token // ""' "${XDG_CONFIG_HOME:-$settings}/pushme-party/config.json" 2>/dev/null
}

# Who to send as, and where to: sets `token` and `api`. Both end up in curl's settings, so nothing odd gets that far.
connect() {
  token=$(read_token)
  [[ $token =~ ^a[A-Za-z0-9]{29}$ ]] || give_up 'there is no token. Set PUSHME_TOKEN to a source'"'"'s token: https://pushme.party/app/sources'
  api=${PUSHME_URL:-https://pushme.party}
  while [[ $api == */ ]]; do api=${api%/}; done
  [[ $api =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ || $api =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?$ ]] || give_up 'PUSHME_URL should look like https://pushme.party.'
}

# POSTs the JSON on stdin: post <where> <seconds>. Prints the reply, and behind it its HTTP status and its length, since
# `$( )` quietly drops what it cannot hold. Fails when the reply did not get here whole. curl is told the token through a
# file descriptor, because anyone on this computer can see a command's arguments.
post() {
  curl -q --silent --show-error --fail --max-time "$2" --header 'content-type: application/json' --data-binary @- \
    --write-out ' %{http_code} %{size_download}' --config <(printf 'header = "Authorization: Bearer %s"\n' "$token") "$api$1"
}

# Sends a push that asks nothing.
tell() {
  local reply
  reply=$(post /1/messages.json 10) && [[ $reply =~ ' 200 '[0-9]+$ ]] || give_up 'the push did not go out.'
}

# A whole number within bounds, or else the default: number <given> <least> <most> <default>. What is given comes from a
# file or a setting, and bash runs commands that hide in a sum, so nothing but digits gets into one. Zeros in front go:
# they would make it octal here, and no number at all to jq.
number() {
  if [[ $1 =~ ^[0-9]{1,12}$ ]] && [ $((10#$1)) -ge "$2" ] && [ $((10#$1)) -le "$3" ]; then echo $((10#$1)); else echo "$4"; fi
}

# True once Claude Code says that nobody answered its prompt. Someone at the keyboard does so within seconds, and their
# phone need not buzz. False when Claude has gone on to something else in the meantime.
nobody_at_keyboard() {
  local owner state
  echo "$$" >"$notes.prompt"
  for _ in {1..120}; do
    owner='' state=''
    { read -r owner && read -r state; } 2>/dev/null <"$notes.prompt"
    [ "$owner" = "$$" ] || return 1
    [ "$state" = unanswered ] && return 0
    sleep 0.5
  done
  return 1
}

decide() {
  printf '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":%s}}\n' "$1"
}

command -v jq >/dev/null && command -v curl >/dev/null || give_up 'it needs curl and jq.'
input=$(cat)
event=$(jq -r '.hook_event_name // ""' <<<"$input" 2>/dev/null)
session=$(jq -r '.session_id // "" | gsub("[^A-Za-z0-9-]"; "")' <<<"$input" 2>/dev/null)
[ -n "$session" ] || give_up 'this is meant to be run by Claude Code.'

# Where one call leaves word for the next. Nobody else can read or write there, which is not true of /tmp.
umask 077
folder=${XDG_CACHE_HOME:-$HOME/.cache}/pushme-claude
mkdir -p "$folder" 2>/dev/null
[ -d "$folder" ] && [ ! -L "$folder" ] && [ -O "$folder" ] && chmod 700 "$folder" || give_up "it cannot keep its notes in $folder."
notes=$folder/$session

# Used by both pushes below. `shown` keeps blanks and invisible characters from pushing something out of sight.
words='
  def project: .cwd // "" | split("/") | last // "";
  def shown: tostring | gsub("\\p{Cf}"; "") | gsub("[ \\t]{9,}"; "        ") | gsub("\\n{3,}"; "\n\n");
  def start($most): if length > $most then .[:$most] + "\n… and \(length - $most) more characters" else . end;
  # One push for each session: a new one takes the place of the last, and so of a question that was answered here.
  def replacing: . + { replace: "claude-\($session)" };'

case $event in
  UserPromptSubmit)
    date +%s >"$notes.started"
    rm -f "$notes.prompt"
    # Of sessions that were cut off.
    find "$folder" -type f -mtime +30 -delete 2>/dev/null
    ;;

  Notification)
    [ -f "$notes.prompt" ] && echo unanswered >>"$notes.prompt"
    ;;

  PermissionRequest)
    connect
    [ "${PUSHME_ASK_NOW:-}" = 1 ] || nobody_at_keyboard || exit 0
    wait=$(number "${PUSHME_WAIT:-}" 1 300 300)
    # A command too long to read on a phone gets no buttons: nobody should allow what they have not seen.
    question=$(jq -c --arg session "$session" --argjson wait "$wait" "$words"'
      project as $project | .tool_name as $tool | .tool_input as $in
      | def ask: . + { buttons: [{ "label": "Allow", value: "allow" }, { "label": "Deny", value: "deny" }], wait: $wait, ttl: $wait };
      if $tool == "AskUserQuestion" then
        { title: "Claude has a question in \($project)", message: ([$in.questions[]?.question] | join("\n") | shown | start(1500)) }
      elif $tool == "ExitPlanMode" then
        { title: "Claude has a plan for \($project)", message: ($in.plan // "It is in the terminal." | shown | start(1500)), markdown: 1 }
      elif $tool == "Edit" or $tool == "Write" or $tool == "NotebookEdit" then
        ($in.file_path // $in.notebook_path // "a file") as $file
        | { title: "Change \($file | split("/") | last) in \($project)?", message: ("\($file)\n\n\($in.new_string // $in.content // $in.new_source // "")" | shown | start(1500)) } | ask
      else
        (if $tool == "Bash" then $in.command // "" else $in | to_entries | map("\(.key): \(.value | tostring)") | join("\n") end | shown) as $what
        | (if $tool == "Bash" then "Run this in \($project)?" else "Use \($tool | ltrimstr("mcp__") | gsub("__"; " ")) in \($project)?" end) as $title
        | if ($what | length) > 1500 then { title: $title, message: "It is too long to show here, so answer it in the terminal.\n\n\($what | start(300))" }
          else { title: $title, message: $what } | ask end
      end
      | if .message == "" then .message = "Answer it in the terminal." else . end
      | replacing' <<<"$input") || give_up 'it did not understand the request.'
    if ! jq -e '[.buttons[]?.value] == ["allow", "deny"]' >/dev/null <<<"$question"; then
      tell <<<"$question"
      exit 0
    fi
    reply=$(post /ask $((wait + 15)) <<<"$question") || exit 0
    # Exactly the value of a button, with a 200. Anything else is no answer.
    case $reply in
      'allow 200 5') decide '{"behavior":"allow"}' ;;
      'deny 200 4') decide '{"behavior":"deny","message":"The user denied this from their phone."}' ;;
    esac
    ;;

  Stop | StopFailure)
    # A subagent that is still at work wakes Claude up again, so it is not done yet.
    news=$(jq -c --arg session "$session" "$words"'
      select(any(.background_tasks[]?; .type | IN("subagent", "workflow", "teammate", "cloud session")) | not)
      | (.last_assistant_message // .error // "" | shown | start(600)) as $said
      | { title: "Claude \(if .hook_event_name == "Stop" then "is done" else "stopped" end) in \(project)", message: (if $said == "" then "Have a look." else $said end), markdown: 1 }
      | replacing' <<<"$input") || give_up 'it did not understand the news.'
    [ -n "$news" ] || exit 0
    started=$(number "$(cat "$notes.started" 2>/dev/null)" 1 999999999999 '')
    rm -f "$notes.started" "$notes.prompt"
    # Without a start it was not asked just now, as when something in the background woke Claude up.
    [ -z "$started" ] || [ $(($(date +%s) - started)) -ge "$(number "${PUSHME_DONE_AFTER:-}" 0 999999999999 60)" ] || exit 0
    connect
    tell <<<"$news"
    ;;
esac
exit 0
