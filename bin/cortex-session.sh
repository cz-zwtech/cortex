#!/bin/bash
# Starts a container's Claude session, resuming its last conversation when one exists.
# When the session leaves the recycle flag and exits, a fresh session starts in its place.
# Recycle runs inside a tool call of the session it ends, so that turn ends mid-turn by design;
# the transcript up to that call is already written, and the fresh session does not resume it.

usage() {
  cat <<'EOF'
usage: cortex-session.sh [--mode interactive|agent] [--context keep|fresh] [--orchestrator <role>]
                         [--prompt <text>] [--cwd <dir>] [dir] [-- <claude args>...]
  Starts claude in dir (--cwd or the positional dir, default $HOME): --continue when the dir
  has a transcript, fresh otherwise.
  The flags are exported as CKN_MODE, CKN_CONTEXT and CKN_ORCHESTRATOR.
  --prompt replaces the first start's prompt (an empty one sends none); a start after a
  recycle keeps the standard fresh prompt.
  Everything after -- is passed to every claude start, before the prompt.
  If the session exits leaving its recycle flag, a fresh claude starts. The flag is
  $XDG_STATE_HOME/ckn/recycle.<member> (member from CKN_MEMBER, else <role>.<pid>), exported
  to claude as CKN_RECYCLE_FLAG, so two sessions in one container never restart each other.
EOF
}

mode=${CKN_MODE:-interactive}
context=${CKN_CONTEXT:-keep}
orchestrator=${CKN_ORCHESTRATOR:-}
dir=
prompt=
prompt_set=
claude_args=()

while [ $# -gt 0 ]; do
  case $1 in
    --mode | --context | --orchestrator | --prompt | --cwd)
      if [ $# -lt 2 ]; then
        echo "cortex-session: $1 needs a value" >&2
        exit 2
      fi
      case $1 in
        --mode) mode=$2 ;;
        --context) context=$2 ;;
        --orchestrator) orchestrator=$2 ;;
        --prompt) prompt=$2 prompt_set=1 ;;
        --cwd) dir=$2 ;;
      esac
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      claude_args=("$@")
      break
      ;;
    -*)
      echo "cortex-session: unknown option $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [ -n "$dir" ]; then
        echo "cortex-session: one dir only (have $dir, got $1); claude arguments go after --" >&2
        exit 2
      fi
      dir=$1
      shift
      ;;
  esac
done

case $mode in interactive | agent) ;; *)
  echo "cortex-session: --mode must be interactive or agent, not $mode" >&2
  exit 2
  ;;
esac
case $context in keep | fresh) ;; *)
  echo "cortex-session: --context must be keep or fresh, not $context" >&2
  exit 2
  ;;
esac

export CKN_MODE=$mode CKN_CONTEXT=$context
if [ -n "$orchestrator" ]; then export CKN_ORCHESTRATOR=$orchestrator; fi

role=${CKN_ROLE:-agent}
member=${CKN_MEMBER:-$role.$$}
recycle_flag=${XDG_STATE_HOME:-$HOME/.local/state}/ckn/recycle.${member//[^A-Za-z0-9_.-]/_}
export CKN_RECYCLE_FLAG=$recycle_flag
min_session_seconds=60

resume_prompt="Resumed after a container restart. You are the $role agent. Re-arm your Cortex watcher now as the session-start context directs, read your inbox, and claim and answer only messages no other member of your role has already claimed or answered."
fresh_prompt="You are the $role agent, running in your own Incus container. Arm your Cortex watcher now as the session-start context directs, then read your inbox, claim only messages no other member of your role has already claimed or answered, and wait for work."

cd "${dir:-$HOME}" || exit 1

# A flag left by a session that a container restart killed is not a request from this one.
rm -f "$recycle_flag"

if ls ~/.claude/projects/"$(pwd | sed 's#[/.]#-#g')"/*.jsonl >/dev/null 2>&1; then
  first=(--continue "${claude_args[@]}")
  if [ -z "$prompt_set" ]; then prompt=$resume_prompt; fi
else
  first=("${claude_args[@]}")
  if [ -z "$prompt_set" ]; then prompt=$fresh_prompt; fi
fi
if [ -n "$prompt" ]; then first+=("$prompt"); fi
claude "${first[@]}"

last_start=0
while [ -e "$recycle_flag" ]; do
  rm -f "$recycle_flag"
  now=$(date +%s)
  if [ $((now - last_start)) -lt "$min_session_seconds" ]; then
    echo "cortex-session: recycle asked again within ${min_session_seconds} s of the last fresh start; not starting another session" >&2
    break
  fi
  last_start=$now
  claude "${claude_args[@]}" "$fresh_prompt"
done

exec bash -l
