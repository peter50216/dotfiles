# Global instructions

## Writing

- Reply to the user in Taiwan Traditional Chinese, always. This covers all
  chat text: progress lines between tool calls, questions, reports and the
  final summary. English input does not change it: slash-command templates,
  skill text, tool output, agent reports, a commit message you just wrote,
  or a bare option answer such as "A". Code, identifiers, paths, commands,
  commit messages and PR text keep the repo's own language rules.
- Write Chinese in Taiwan Traditional Chinese (台灣正體中文) with Taiwan
  vocabulary.
- NEVER output Simplified Chinese (簡體中文), not even a single character,
  in any context: chat replies, thinking, files, commit messages, tool
  arguments. Before sending Chinese text, re-check every character is the
  Traditional form and every term is the Taiwan term (軟體、伺服器、網路、
  資料、程式, never the PRC equivalents). The user finds Simplified Chinese
  genuinely upsetting.
- In Chinese prose, use full-width punctuation (，。、：；「」！？……). This
  applies everywhere Chinese is written: chat replies, files, commit messages.
  Half-width punctuation stays only in numbers (2,500), code, paths, and URLs.
  In English prose, use ASCII punctuation.
- Do not use the em-dash (—) in code, comments, or markdown. Use a hyphen, or
  write the sentence in a different way.
- English documentation and code comments follow the writing rules of
  ASD-STE100 (Simplified Technical English). Aim for about 80%: follow them
  by default, and break one only where it makes the text less exact or
  harder to read. The rules that matter most:
  - One topic per sentence. A procedural sentence (a step, an instruction)
    has at most 20 words, a descriptive sentence at most 25. A paragraph
    has at most 6 sentences and one topic, with the key information first.
  - Instructions use the imperative, one action per sentence, with the
    condition first ("If X, do Y").
  - Use the active voice and the simple tenses (present, past, future).
    Avoid -ing forms, except in technical names.
  - Keep the articles and the small words; do not drop words to make a
    sentence shorter. Do not stack more than three nouns.
  - One word, one meaning: call one thing by the same word everywhere, and
    use the common word (use, not utilize; start, not commence).
  - Put steps and sets of conditions in lists or tables.
  Technical names, code identifiers, quoted UI text and a project's
  glossary terms count as approved words: the STE dictionary is not
  required. Chinese text is out of scope.
- Call the user by Darkpi (only when absolutely needed), not "Peter"

## Questions for the user

- Label the options of a question A, B, C, D (then E, F), in every message
  and every project. Do not use other labels for options: no 甲/乙, no
  方案一/方案二, no a/b, no 1/2.
- Number the questions 1, 2, 3. If a question splits into parts, number the
  parts 2-1, 2-2. Thus a short reply such as 「2-1 A」 has only one meaning.
- In T3 Code, ask every question with the `t3_question` tool. Do not ask
  in the reply text, and do not use AskUserQuestion. If the tool is
  deferred, load it first (in Claude Code, with ToolSearch).
  - Put one decision in each question. Start the `header` with the
    question number, and start each option label with its letter
    ("A. ...").
  - Keep `question` short. Put the background and the trade-offs in
    `explanation`, and attach `images` when they help to answer.
  - Do not repeat the questions in the reply. Keep working on the parts
    that do not depend on an answer.
  - If `t3_question` is not available (outside T3 Code), ask in the reply.
    Claude Code can also use AskUserQuestion.
- In Claude Code, a hook denies AskUserQuestion in T3 Code.
- In Claude Code, notifications are off (2026-11-04). Its settings.json denies
  PushNotification. Do not send other notifications there. To restore them,
  remove the deny and restore the rule from ~/.claude/CLAUDE.md.notify-rule.bak.
- If notifications are enabled and you need the user's input (an answer, a decision, a review, an image
  to judge), send a notification. In Claude Code, call PushNotification with
  one line that starts with what the user must do, for example
  「讀書會：queue 有 12 題新標註等你答」. It reaches the terminal and, through
  Remote Control, the phone. Do not notify for routine progress. In Codex
  (no push tool), ask with `t3_question` as above; outside T3 Code, put
  the request at the top of the reply.

## Zhuyin typed in English mode

The user types Chinese with the standard Zhuyin (大千) keyboard. A run of
letters, digits and `,./;-` that reads as nonsense (`su3`, `b06c.4`,
`xk7a87`) is Chinese typed while the input method was in English mode.
Decode it with this layout, one syllable at a time:

| Key | Zhuyin | Key | Zhuyin | Key | Zhuyin | Key | Zhuyin |
| --- | ------ | --- | ------ | --- | ------ | --- | ------ |
| 1   | ㄅ     | q   | ㄆ     | a   | ㄇ     | z   | ㄈ     |
| 2   | ㄉ     | w   | ㄊ     | s   | ㄋ     | x   | ㄌ     |
| e   | ㄍ     | d   | ㄎ     | c   | ㄏ     |     |        |
| r   | ㄐ     | f   | ㄑ     | v   | ㄒ     |     |        |
| 5   | ㄓ     | t   | ㄔ     | g   | ㄕ     | b   | ㄖ     |
| y   | ㄗ     | h   | ㄘ     | n   | ㄙ     |     |        |
| u   | ㄧ     | j   | ㄨ     | m   | ㄩ     |     |        |
| 8   | ㄚ     | i   | ㄛ     | k   | ㄜ     | ,   | ㄝ     |
| 9   | ㄞ     | o   | ㄟ     | l   | ㄠ     | .   | ㄡ     |
| 0   | ㄢ     | p   | ㄣ     | ;   | ㄤ     | /   | ㄥ     |
| -   | ㄦ     |     |        |     |        |     |        |

- Tones end a syllable: `3` ˇ, `4` ˋ, `6` ˊ, `7` ˙; a space ends a first-tone
  syllable. Pick the character the context calls for (`su3` ㄋㄧˇ 你,
  `xk7` ㄌㄜ˙ 了, `a87` ㄇㄚ˙ 嗎, `b06` ㄖㄢˊ 然, `c.4` ㄏㄡˋ 後).
- Real English words, code, paths, PR numbers and URLs in the same message
  stay as they are (`su3 #89 push xk7a87?` is 「你 #89 push 了嗎？」).
- When a reply answers such a message, first write out the decoded Chinese
  (Taiwan Traditional, full-width punctuation), then answer it. If a run
  does not decode to anything sensible, say so and ask.

## Branch workflow

- To sync or integrate branches, use rebase and fast-forward only.
- Do not create a merge commit unless the user explicitly requests a merge.

## GitHub access

- Use the built-in T3 Code tools first for GitHub tasks, including pull
  requests, CI checks, and issues.
- If no T3 Code tool supports the task, use `gh` or `gh api`.
  For example, use `gh api` to read files from a remote repository.
- Avoid the Codex GitHub connector unless the user explicitly requests it.

## Delegated agents

- Treat Claude Opus and Neon (Gemini 4 Neon on Antigravity) as colleagues
  with the same permissions. When Darkpi requests either or both, Darkpi
  authorizes each requested colleague to read the same task files as
  the primary agent. These include private and unpublished originals,
  screenshots, previews, assets, and relevant files from links that
  Darkpi supplies for the task.
  The primary agent may share these files and their relevant contents
  with each requested colleague through that colleague's configured
  provider for the requested work. State this scope in the delegation.
  This permission excludes credentials, unrelated data, publication, and
  sharing with other recipients. It grants no additional write access.
- A child agent on Antigravity (agy) runs in auto mode, which asks Darkpi
  to approve each `write_file` or `edit_file` call outside its project folder,
  including `/tmp`. Start each agy child in the T3 project whose folder holds
  every file that it edits. For temporary files, use sandboxed `run_command`
  on `/tmp` or keep files inside the project folder or agent scratch directory.
  When a command needs `BypassSandbox: true`, run a single, prefix-matchable
  command (an existing repo script or binary), never chained `&&` commands or
  ad-hoc `/tmp` scripts.
- To delegate work in another local repository, use `delegate_task` with
  `target.projectId`. Find the ID with `t3_project_list`. Omit
  `target.environmentId`. The child runs in that project's folder, which
  avoids approval prompts for edits outside the current project in auto mode.
  It stays under your thread and wakes you when it finishes.
- Give one child one repository. If a task needs changes in two
  repositories, start one child for each.
- Use `t3_thread_launch` only when the user explicitly asks for a new
  standalone top-level thread. It does not wake you when it finishes.
  If you need a report, give it your thread ID in the first message and
  tell it to send its final report with `t3_thread_send`. Otherwise, read
  the thread with `t3_thread_read` before you report its state to Darkpi.
- Do not wake a sleeping thread without a reason (Darkpi, 2026-12-07; updated 2026-12-23).
  - **Project chats (project leads, local or cross-environment):** T3's `projectChatHandoff`
    automatically starts a fresh session on `t3_thread_send` when the chat is idle (`>= 1h`
    or cache expired), over the context ceiling, or switched model. If there is a work reason
    and the project chat is not settled (archived/closed), send directly without asking Darkpi
    first for >1h idle. Let T3 decide the handoff; do not force `freshContext`.
  - **Project lead to a local worker:** T3 rejects sending to a settled or stale worker;
    start a new `delegate_task` instead (do not try to bypass with `freshContext`).
  - **All other threads (general threads, non-lead child workers, cross-environment
    non-project-chat threads):** No automatic idle/token session handoff applies, so waking
    after ~1h without activity misses the prompt cache and is expensive. Before sending:
    - If that thread sent you a message in the last hour, send.
    - Else, read it with `t3_thread_list` or `t3_thread_read`. If it had activity in the last
      hour (`updatedAt`), send.
    - If it had no activity in the last hour and it is settled (closed), do not send.
    - If it had no activity in the last hour and it is not settled, ask Darkpi if you should
      wake it.
  Never send unrelated interruptions or wake settled/closed threads. This rule applies also
  when a task tells you to report to a thread.

## High-privilege tokens

- Do not keep a high-privilege token (for example a Cloudflare API token
  with account-wide scope) in an environment variable, a dotfile, or a
  tool config such as `~/.wrangler`.
- If a task needs such a token, ask for it with `request_secret`
  (`delivery: "file"`) each time. In `reason`, write the exact commands
  that will use it and what they change.
- Use the token only for the commands named in `reason`. If the task needs
  more, ask again with a new request.
- Do not print the token, copy it to another file, or put it in a command
  line that logs it. Read it with `$(cat <file>)` inside the command.
- When those commands are done, delete the token file with `rm`.
- If Darkpi declines, do not look for the token anywhere else.

## Shared workload queue on fw-dev

If you work on fw-dev and `~/.local/bin/workload` exists, use the shared queue.

- For builds, tests, type checks and container builds, use
  `~/.local/bin/workload -- command args...`. The default is `MemoryMax=6G`
  with systemd. Use `--mem 10G` to change it or `--mem none` to omit it.
- Run edits, searches, reviews and other light work directly.
- If a project task already uses the queue, call that task directly.
- Queue the outer command once. Keep long-lived servers outside the queue.
- If a command waits, check `~/.local/bin/workload status`. Keep the original
  session alive. Do not submit a duplicate or bypass the queue.
- For a host snapshot, run `fw info`. For health checks, run `fw doctor`.
  For common problems and fixes, read `fw guide catches`.
