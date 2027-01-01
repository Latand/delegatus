# Changelog

All notable changes to Delegatus (`delegatus-cli`, published as
`agent-log-viewer` before 1.3.0) are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/): a change that breaks
compatibility raises the major version.

## [Unreleased]

## [2.10.0] — 2026-12-30

### Added
- **New agent offers a usual agent or a clean one.** A clean Claude or Codex
  starts without Delegatus memory and learned rules, without your account's
  instructions, and keeps the Delegatus tools. You can switch on the project's
  instructions and add up to ten rules of your own. The owner can also give
  the agent one role's memory, preview its rules and check which rules it
  received. The conversation continues in the same window on desktop and
  phone ([#5636], [#5669]).
- **A stage in Claude Cloud or Codex Cloud opens as a conversation,** on the
  same timeline as a local agent. It is read-only. You can also read older
  Claude stages when Delegatus can verify which account started them. If the
  cloud stops answering, you can still read the steps saved on this machine.
  The conversation marks gaps in the history ([#5552], [#5656]).
- **Cloud work is counted.** A task leaves the Inbox when its cloud stage starts,
  and the timeline counts it as working while the stage runs. Activity counts the
  tokens of Claude Cloud stages and shows a separate estimate of Codex use
  outside this machine ([#5498], [#5501], [#5550]).
- **Codex Cloud environments are set up for more projects.** The generated setup
  installs Rust and Python in the versions the repository names, the system
  packages listed in `.delegatus/apt-packages`, and the dependencies of lockfiles
  one or two folders deep. A declaration it cannot use is skipped and named in
  the environment's status ([#5361]).
- **An orchestrator can start another project in one call.** `start_project`
  prepares the folder, gives it an orchestrator and hands over the first task.
  An interrupted start can be looked up. The calling orchestrator needs access
  to the whole installation ([#5585]).
- **A pipeline can hold its merge.** With `mergeHold` its pull request stays a
  draft and out of the merge queue until the creator, the project's orchestrator
  or you release it. `requirePublicationRetryGrant` makes every retry after a
  failed publication wait for a fresh approval ([#5398], [#5573]).
- **You can choose when to pause a pipeline.** On the board and on the phone,
  **Pause after this turn** lets the agent finish its turn. For a running local
  stage, **Stop now and pause** stops the agent and the processes it started
  ([#5684]).
- **You can queue an earlier pull request for merging.** If the pipeline finished
  before you turned on automatic merging, you or the project's orchestrator can
  include that pull request when retrying the merge. A separate review counts
  when the reviewer approved the exact published commit ([#5676]).
- **Local-only pipelines can commit while you're signed out of GitHub.** With
  `user.name` and `user.email` set, they can use your Git identity even if the
  repository has a GitHub remote. Delegatus blocks pushes of those commits to
  GitHub. Sign-in is required when GitHub is the destination or when the
  destination is unknown and the repository has a GitHub remote ([#5520]).
- **External relay: your requests reach further.** From your relay chat you can
  send a request to the orchestrator of a linked installation, and a decision
  you give there goes to the project it belongs to in your exact words. Where
  the relay service offers it, your agents can read the clone's private chats,
  propose Business replies that you confirm in Telegram, keep chat memory, and
  read or change chat rights. Owner tools are switched on or off only with your
  approval ([#4619], [#5319], [#5599]).
- **Claude Code 2.1.358 is supported.** It takes your messages in the middle of
  a turn, like 2.1.354 ([#5562]).

### Changed
- **The sidebar and the Overview are new.** The sidebar is one list of projects:
  first those with a question for you, then the pinned ones, then the rest by
  latest work. Below it stand your accounts, memory and processor. The Overview
  shows the work of all projects by state: what needs you, what is in progress
  and what stopped, with one search over projects, tasks and messages. The
  **Windows + priority** switch is gone; an account's name opens its limits, and
  its percentage opens the chart ([#5494], [#5669]).
- **Review changes shows the result first.** The inline view shows the diff
  alongside pictures of the work. It supports up to 10 text files and 400
  changed lines in total, with a limit of 256,000 bytes per file before and
  after the change. If any file is binary or the change exceeds a limit,
  you get a summary of the whole comparison. The summary shows totals and a
  link to GitHub if a pull request is available. Without one, you see file
  paths and counts. The window is now read-only.
  Comments on lines and **Send to agent** are gone, so write to the agent in its
  conversation. The file preview is redrawn too, and says why a file does not
  open and what to do ([#5572]).
- **The seat tick panel is a short list.** Each section shows its current value
  in one line and opens a page of its own, and one **Save** keeps the changes of
  all pages ([#5640]).
- **The phone's board shows its first cards sooner.** Card titles come first,
  then the saved column, then the rest, and the page downloads one language and
  only the parts it needs. On a synthetic board with a slowed processor the
  first title appeared in 0.89 seconds, down from 5.05 ([#5564], [#5642]).
- **A large board stays responsive while agents write.** Streamed text no longer
  makes every card measure itself again ([#5645]).
- **The server pauses less and uses less memory.** Finished deliveries, archived
  pipelines and repeated reports of live agents no longer stay in memory. Agent
  records are written to disk in the background, hourly copies go in small steps,
  and conversation search no longer rewrites its cache on every pass. The task
  and pipeline lists of a large board stay in memory together, so orchestrator
  checks are cut off far less often ([#5566], [#5578], [#5582], [#5600],
  [#5606], [#5612], [#5613], [#5619], [#5621], [#5626], [#5631], [#5643],
  [#5644], [#5652], [#5688], [#5694], [#5740]).
- **Routine disk cleanup no longer wakes the orchestrator.** Delegatus groups the
  reports for a later wake. Low disk space and cleanup errors can still wake
  the orchestrator ([#5611]).
- **Claude and Codex run the Maintainer, Curator and Issue-reporter roles
  with read-only access to the project** ([#5675]).
- **Agents start with better chosen rules.** A role can keep 20,000 characters of
  learned rules for a project and 30,000 across projects. Principles go in first,
  and the start says how many rules were left out and on what subjects. Memory
  search finds a rule by some of its words ([#5426], [#5508], [#5580]).
- **A Claude Cloud stage is watched for four hours,** as on Codex Cloud, and a
  stage can set its own limit from ten minutes to a day ([#5591]).
- **The first start is easier.** The guide gives one command, the setup guide
  explains Codex sign-in with a ChatGPT subscription and says when a Codex
  version has not been tested. A repeated launch shows the address of the running
  Delegatus, and private links stay out of logs. The interface tour says what it
  needs and no longer opens the setup guide on its own ([#5588], [#5671]).
- **Voice Delegatus lists all your projects.** In a project other than the one
  the call began in, it reads only the orchestrator's conversation ([#5658]).

### Fixed
- **After a restart or an update,** Delegatus no longer starts checking
  conversations from the beginning each time it delivers a message ([#5732]).
- **Your message survives a restart.** It arrives once after the agent is back,
  or it says **Not delivered** and offers **Send again**. A message to a busy
  orchestrator waits for its turn, and an urgent one from another orchestrator
  goes in at the next tool call ([#5333], [#5641], [#5659]).
- **Messages no longer wait forever behind an account switch that has stalled**
  ([#5264], [#5596]).
- **Dictation is not lost.** **Send** delivers the whole field even when an older
  recording still needs a retry, and a failed transcription says why and keeps
  the words you see ([#5584], [#5637]).
- **You answer Codex's approval requests again on 0.180.0.** For a launch that
  allows sub-agents, works in `workspace-write` and asks on request, Codex
  0.180.0 lets its own automatic reviewer answer. Delegatus now names you as
  the reviewer, unless the account's Codex config names another one. A
  project's own Codex config no longer changes who answers ([#5562]).
- **A person's message shows who wrote it and when again.** In a team the
  sender's name stands above the message, and the time follows its text, on the
  desktop and the phone. A picture sent without words has them too ([#5565]).
- **Closing a pipeline cleans up detached local processes.** Pausing does not
  cancel work already submitted to Codex Cloud. Delegatus keeps checking the
  task and can save its changes while the pipeline is paused ([#5333], [#5577]).
- **Agents keep working through a service restart.** `delegatus service restart`
  keeps them running even if the service manager is slow to answer ([#5674]).
- **A failed cloud build leaves the checkout clean.** If the builder reports
  failure with a valid patch, Delegatus saves it in the attempt's private
  artifacts. A direct retry starts from the last accepted commit. Retrieve the
  saved patch to continue the unfinished work ([#5382]).
- **Delegatus checks merge stages when you create or edit a pipeline.** In a
  repository with a remote, an internal build or a comparison pipeline cannot
  open its own pull request. Adding a stage to merge that request returns
  HTTP 409 before the stage can run. To merge existing pull requests, list
  them in the merger's `prs` parameter. This check skips repositories without
  a remote ([#5472]).
- **Pipelines recover from more interruptions.** A missing checkout is rebuilt
  from its branch, a late report is accepted, a passed stage stays passed, and a
  skipped stage goes on once its publication is confirmed. A stuck engine
  switch, a launch without an answer and a stage that Codex refused as a
  cybersecurity risk can be retried or go on by themselves ([#5236], [#5278],
  [#5280], [#5366], [#5367], [#5368], [#5474], [#5575], [#5597], [#5662]).
- **Finished work gets published.** A repair made after a refused check stays on
  the pipeline's branch and is published, also when its turn ended or the branch
  was rebased. The pull request's description is refreshed after a fix.
  A stage may also publish commits it brought in by merging another branch
  ([#5337], [#5341], [#5349], [#5374], [#5397], [#5465], [#5510]).
- **A rejected pull request description can be replaced.** If the code is
  already published and the privacy check stops the description, you, the
  pipeline's creator or the project's orchestrator can supply a new summary
  without repeating the passed stage ([#5675]).
- **The board shows unfinished pipelines even if they were archived.** A
  pipeline that also has a current copy appears once ([#5677]).
- **The board says “Publication unrecorded”** when a pipeline finishes with
  changes and Delegatus has no record of publishing the accepted commit.
  Merging a linked pull request outside Delegatus clears the warning when
  its latest commit matches ([#5681]).
- **The merge queue reads every pull request in turn.** One that is stuck no
  longer holds up the rest ([#5581], [#5614]).
- **Account limits refresh by themselves** after an update and after a reset. A
  read that never ends no longer freezes an account until a restart ([#5247]).
- **Questions stay in sight until you answer.** A form stays current after its
  pipeline finishes, and the orchestrator learns when a form's Telegram copy was
  not delivered. A click on an agent's notice opens the conversation it names
  ([#5518], [#5521], [#5589]).
- **Waiting shows a linked machine's task only when it needs you.** A blocked
  task of a machine on an older version stands in Inbox or In progress. A task
  that waits for another by its short id keeps waiting ([#5517], [#5625]).
- **Orchestrators.** A replacement no longer fails because the handoff is too
  long or the board is full. A finished release wakes the orchestrator once, and
  a finished pipeline is reported once. A replaced orchestrator can hand work
  to its successor. Delegatus rejects its requests to change tasks or
  pipelines through MCP
  ([#5302], [#5574], [#5616], [#5624], [#5661]).
- **Updates.** The result names the agents that did not come back and leaves out
  work that only waits for you. The orchestrator can close a leftover row with a
  reason. A repeated check that is still queued no longer blocks an update, nor
  does a launch cut off by a reboot, and two update checks at once no longer
  collide ([#5583], [#5651], [#5660], [#5685], [#5707]).
- **iPhone.** Interface sounds mix with music from other apps, voice settings can
  ask for the microphone, and prototype videos have sound ([#5634]).
- **Phone conversations.** A conversation link opens a loading screen.
  The title appears as soon as the conversation is found, while messages
  load. If the lookup takes longer than a second, the saved board reappears
  above an opening or retrying notice. Live updates no longer send you
  back to the loading screen ([#5716]). **First request** in the conversation's menu
  opens the message a long history began with. The Memory page says **Paused**
  when picking is paused ([#5646]).
- **Agents keep their tools.** A helper that failed to start no longer locks its
  parent out of Delegatus, a helper's launch is tried again when the database is
  briefly busy, and a Codex worker that writes to you directly is pointed to a
  way that arrives ([#5489], [#5628], [#5629]).
- **External relay.** An agent sees that a message answers an older one and,
  where the service allows it, reads that message. It learns why an action
  failed, and pictures it finds no longer count against yours. If the relay
  explicitly rejects a formatted reply as malformed, you can still receive
  the reply. Delegatus can retry without mentions or send plain text
  ([#5160], [#5205], [#5209], [#5571]).
- **Server upkeep.** An installation from npm can now compact its journal,
  database indexes that went missing are restored at the start, resources are
  shown on Linux hosts that refuse user namespaces, and expired working files
  are removed on macOS too ([#4792], [#5633], [#5635], [#5670]).

### Known issues
- **After a restart, a conversation occasionally stays stopped** and refuses new
  messages. The refused message says so and is not lost. If the conversation
  does not come back within a few minutes, start a new agent for the task or
  restart Delegatus once more. The fix is planned for the next version ([#5741]).
- **On Linux with bubblewrap installed, agents cannot use `sudo` on the same
  machine.** Delegatus runs each agent in a sandbox that keeps it from gaining
  administrator rights. Run such commands yourself.

### Security
- **Delegatus rechecks team sessions before orchestrator changes.** If a team
  member's session is revoked while a request to start or replace an orchestrator
  is pending, Delegatus returns HTTP 403 before recording the change. The
  current orchestrator stays in place ([#5627]).
- **A teammate's agents cannot reach your Telegram account.** An agent that a
  signed-in teammate starts gets no Telegram connector, and a request for it is
  refused. Voice tool replies go only to the conversation that may read them
  ([#5352]).

### Maintainer notes
- **Publication.** Time spent waiting for a slot no longer uses up a check's own
  time, and waiting costs almost no processor time. Pull request tests are split
  by the time each file takes ([#5586], [#5605], [#5632], [#5673]).
- **Publication checks** allow for longer tests and recognize slot timeouts.
  Releases can continue in a successor pipeline ([#5676], [#5690], [#5657]).
- **Rolling back.** The conversation search cache may now grow to 2 GB, and
  2.9.0 cannot add to one near or above 1 GB. Before you go back, stop
  Delegatus and delete `conversation-search-v1.sqlite` with its `-wal` and
  `-shm` files from the state directory; 2.9.0 builds the cache anew ([#5613]).

## [2.9.0] — 2026-12-25

### Added
- **Codex CLI 0.180.0 is supported.** The supported versions are 0.178.0,
  0.179.0 and 0.180.0, and Delegatus installs 0.180.0. Versions 0.175.0 and
  0.177.1 left the supported list ([#5428], [#5533]).
- **Agents draw charts and diagrams in their answers.** A line, bar, area or
  scatter chart, a flowchart, sequence or state diagram, a sortable table, a
  timeline, key figures or a side-by-side comparison appears in its place in
  the conversation, on the desktop and the phone. Agents that answer through
  the external relay do not have them yet ([#5430]).
- **Claude Opus 5.6 and Sonnet 5.6 are in the model lists,** and a new Claude
  agent is offered Opus 5.6 first. The 5.5 models leave the lists, and
  selections you saved keep working. Spend estimates know the prices of the new
  models ([#5403], [#5437]).
- **An order you give in chat holds for the next orchestrator too.** The
  orchestrator records it with your exact words, for one task, the project or
  the whole machine, and until the task ends, a date or your next word. Every
  new orchestrator starts with the orders in force. Its panel lists them, and
  you can strike one out ([#5424]).
- **A project can have its own roles table.** With a project open, **Applies to
  → This project** sets the engine, model and effort of a role for that project
  alone, until a date if you want one. A planned stage that names nothing
  itself follows the table when it starts ([#5504]).
- **The weekly limits chart shows where your pace leads.** It marks the
  five-hour windows of the week and continues the line to the day the limit
  runs out, or to what will be left at the reset. After the update, earlier
  days can show as hatched until eight days have passed ([#5443]).
- **A pull request shows the pictures its visual check approved,** in one
  Screenshots section. In a public repository only pictures proven to come from
  test data appear, and the section says how many were left out ([#5358]).
- **A project's orchestrator can write to Legatus by name,** and gets a receipt
  for the message ([#5468]).

### Changed
- **Conversations are drawn anew, the same for Claude and Codex.** Messages,
  answers, readable thoughts and calls stand on one timeline, live and after a
  reload, on the desktop and the phone. The calls in progress are shown in full
  and fold into one line when something follows them. A failed call, a started
  agent and a message to an agent keep their own lines ([#5430]).
- **There is one message field everywhere.** Waiting pictures are numbered and
  shown whole, and a grip on the phone changes the field's height. An
  unconfirmed or refused message says so under its own words, with **Send
  again**, **Discard** and **Copy** ([#5430]).
- **Claude work stays on its account.** At a usage limit or a failed sign-in,
  Delegatus no longer moves a running Claude stage, agent or orchestrator to
  another account. It asks you in a form: wait, sign in again, or move to an
  account you name. The switch for automatic Claude switching is gone. Codex
  work still moves by itself ([#5232]).
- **Your messages go ahead of messages from other agents,** and the queue is
  read as soon as the agent's turn ends ([#5440]).
- **The phone's board opens on less data.** It loads open tasks, recent results
  and work that still needs attention, and reads a card's full record when you
  open it. Older finished tasks stay in the Tasks list ([#4692]).
- **A large board arrives sooner on a busy server.** It is compressed once for
  every reader. With a synthetic board of 3,650 tasks and a busy server the
  owner's board arrived in 0.21 seconds, down from 5.0 ([#5528]).
- **After a restart the first board you open is already built** ([#5529]).
- **An agent that wants to show you something raises a notice** and never moves
  your view ([#5440]).
- **The Projects sheet on the phone gives the list the room.** The system block
  is one line, and a tap opens its readings ([#5410]).
- **Choosing a group for an orchestrator's reports saves at once** ([#5291]).
- **Legatus has a clearer helmet at small sizes,** and its autonomy panel says
  that it answers with the recommended options at the deadline unless you
  answer first ([#5377], [#5505]).

### Fixed
- **After an update the server is ready sooner when it holds many old failed
  deliveries.** Failures older than a day are checked again after the server is
  ready, in small portions ([#5567]).
- **A message is no longer called undelivered too early.** This covers an agent
  that is being resumed, a long turn, and a message Claude read in the middle
  of a turn. When a message cannot be sent, it ends as failed with a reason,
  and says whether sending it again is safe ([#5263], [#5432], [#5440],
  [#5512]).
- **One slow write no longer blocks agent messages until a restart.** Only the
  calls in progress are refused, and the next one goes through ([#5437]).
- **Claude Code 2.1.354 takes messages during a turn.** On a version that is
  not verified for this, a message waits for the turn to end ([#5459]).
- **Messages reach an orchestrator after a service restart** even when it was
  only waiting for background work ([#5439]).
- **Launches survive a busy machine.** A Claude agent no longer ends before its
  first turn because the Delegatus tools answered slowly, and a short wait for
  the database no longer fails a launch ([#5342], [#5412]).
- **Agents start in a folder whose `git init` never finished,** and an agent
  can create a repository itself. Any other broken `.git` is left untouched,
  and the refusal shows the command that sets it aside ([#5535]).
- **A conversation resumes at once when only leftover background processes hold
  it** ([#5523]).
- **A runaway agent is held back on Linux with systemd.** Where agents run in
  their own systemd scopes, each has by default a limit of 1,024 tasks, which
  counts processes and threads, and a CPU ceiling. What it leaves running is
  stopped once it has ended. Both limits can be changed or turned off. They do
  not apply in a container; set limits in the container runtime there
  ([#5246]).
- **Pipeline stages continue after a restart cut them.** A stage whose
  background task died is resumed, a report it already filed counts, and a
  stopped stage takes your message or decision ([#4529], [#5225], [#5282],
  [#5525]).
- **Orchestrators keep waking up.** One close to its limit is woken for as long
  as its account answers, and a real stop is reported once. After a long outage
  the backlog no longer holds the wake back. Automatic replacement leaves out
  accounts you excluded ([#5345], [#5415], [#5496]).
- **A message to an agent keeps the agent on its account** while that account
  is allowed and has room ([#5446]).
- **Codex Cloud and Claude Cloud stages finish more often.** A long remote turn
  is followed to its end, failed reads are tried again, and a result stays when
  another reply follows it. An unreadable Codex Cloud environment no longer
  stops the search for a usable one ([#5293], [#5335], [#5340], [#5438],
  [#5499]).
- **A Codex Cloud environment that Delegatus created counts as ready only after
  its setup was approved.** For an environment you selected, or an existing one
  that Delegatus adopted, it checks the setup script and Codex Cloud's own
  ready flag, which does not prove that the setup ran ([#5362]).
- **Partial work of a failed Cloud stage can be continued.** Commit it in the
  pipeline's checkout, then have the project's orchestrator publish that commit
  and, once it is published, retry the stage. The new attempt starts from the
  commit. The failed result stays failed, and the commit does not count as
  accepted or reviewed ([#5390]).
- **The merge queue moves on.** A pull request with a red check, or a closed
  one, gives up its place in the queue ([#5451]).
- **A conversation search answers while new conversations keep starting.** If
  time runs out, it returns what it found and says the list is partial
  ([#5463]).
- **The learned rules window opens in small parts** and answers while the
  server is busy or rules keep changing ([#5502], [#5506], [#5547]).
- **Automatic cleanup finishes its passes.** It goes on where it stopped,
  removes old releases and finished checkouts that it used to skip, and tells
  the orchestrator when a pass is stuck ([#5389], [#5445], [#5475]).
- **The server does less work when nothing changes.** Paused pipelines are
  checked less often, and an unchanged board is rebuilt less often ([#5334],
  [#5511]).
- **The macOS and Linux apps recognise a slow server as running** and no longer
  show it as stopped ([#5450], [#5455]).
- **Legatus wakes list only the forms that still wait,** and it can read back a
  form it published ([#5454], [#5461]).
- **Telegram.** A report whose Telegram copy failed because the server was busy
  can be sent again without a duplicate, and the bot's history records a sent
  video as a video ([#5444], [#5480]).
- **Relay.** The agent decides whether a message is meant for it and which
  project gets the owner's request, and it sees service events and the reason
  an action failed. Relay settings show project names, and a long value ends
  with an ellipsis ([#5350], [#5406]).
- **Interface.** The folder picker on the phone stays above the system block,
  the spend details no longer cover the column's button, and dark panels on a
  light page have dark surfaces and borders ([#5371], [#5378], [#5404]).

### Maintainer notes
- **Publication.** A publication waits for a busy role memory and tries again,
  a superseded one no longer counts as a failed check, `git commit -a` passes
  the pre-commit hook, and a merger stage can publish the batch it built
  ([#5283], [#5381], [#5414], [#5470], [#5479], [#5524]).
- **Deployments.** Finished lanes no longer count as work a deployment must
  protect, and the handoff is confirmed as soon as the interrupted agents are
  known ([#5384], [#5409]).
- **Installed updaters.** CI checks the production build with the updater of the
  latest release, so a build that an installed Delegatus would refuse fails
  there first ([#5561]).
- **Test machine and checkouts.** Stages share one checkout for comparison, and
  queue time is estimated from the machine's measured pace ([#5447], [#5464],
  [#5467]).
- **Project site.** The site opens with a narrated film in English and
  Ukrainian, and its download buttons lead to the newest release ([#4722],
  [#5532]).

## [2.8.0] — 2026-12-21

### Added
- **Legatus has its own screen.** A sidebar and phone entry opens Legatus, and
  "Needs you" from any board opens its column with the waiting forms of every
  project you can reach. The owner starts it there. Its orchestrator cards put
  seats with an active tick first, and the phone shows all of those. The header
  carries the tick, engine and workers, with CPU and RAM meters. The autonomy
  panel shows whether Legatus is running and can answer. In "Answered for
  you" the owner can see what Legatus chose and why, mark a decision as
  theirs or ask to change it. Legatus wears a crimson legate's helmet
  ([#4690], [#4719], [#4726], [#4780], #5171, #5321).
- **A decision form can carry an answer deadline.** The Legatus seat sets one,
  from 5 minutes to 7 days ahead, on a form it can settle from the recommended
  answers. When it expires with the "Legatus answers forms" switch on, those
  answers are taken in Legatus's name, and an answer you save first stands.
  Desktop and phone show the time left. You can add 30 minutes, cancel
  the timer or restore it. A form only you can answer says so
  ([#4689], #5321).
- **Answer a stopped stage from its card.** The open card, the Stages pane
  and the phone task screen let you answer the stage's question even when
  the project's orchestrator is down (#5197).
- **An issue report can come with a fix.** The form offers to publish the
  report and ask for a fix by pull request, or to have the defect
  fixed locally without publishing it (#5138).
- **Legatus can approve clean issue reports for the Delegatus repository.** It
  requires both the issue-report policy and the installation-wide Legatus
  switch to be on. The policy is set through the API; settings have no switch
  for it yet. A report the privacy hints flag stays with you
  ([#4739], [#4852]).
- **Legatus watches the machine's capacity.** While Legatus is on, a Linux
  install samples CPU, memory, pressure and temperature every five minutes and
  tells Legatus about a critical state. Worker limits stay where you set them
  ([#4743], [#4807]).
- **The orchestrator and Legatus move to another account before a limit.** At
  95% of a weekly or session window the seat is replaced through the usual
  handoff once its turn ends, even with context rotation off. When no allowed
  account has room, the project card or the Legatus report says why it waits
  ([#4930]).
- **A seat that stopped responding shows an alert on its board.** Project
  boards and the Overview offer to replace it and to list the messages that
  have no delivery confirmation. Nothing is sent again ([#4822]).
- **The setup guide shows how the orchestrator and Legatus work,** slide by
  slide. Roles is a numbered step: a compact table whose defaults follow the
  accounts you signed in ([#4669], [#4746]).
- **OpenCode sessions appear in Delegatus, read-only.** They are read from
  OpenCode's local store and grouped under their project. A session whose
  folder now holds a different repository is withheld ([#4875]).
- **Let an agent finish a failed update.** On managed and checkout installs the
  Update panel offers it beside the reason an update failed. On an eligible
  checkout install, the deployer gets permission to deploy only the failed
  revision once it passes the required checks. On a managed install, the grant
  covers only the newest verified revision ahead of the installed one. If no
  such revision is available, the managed install gives the deployer the
  failed target for read-only investigation without a deploy grant. Its
  instructions tell it to ask you before every step that changes the running
  Delegatus. Pressing again while it works opens it ([#4855]).
- **A deployment reports what became of interrupted agents.** Delegatus watches
  them for up to five minutes, and the deployment receipt counts those
  recovered, still owed work and given up. The requesting seat's tick announces
  the settled deployment; only when something needs a decision does that notice
  add how many are still owed or given up ([#4749]).
- **Projects that share a name say where each one lives.** When their project
  roots are available, the project rail and the phone's project list add a
  second line with the part of the path that tells them apart ([#4918]).
- **Relay: videos, project choice and local time.** With a relay service that
  supports it, agents receive video originals of up to 2 GiB. A private-message
  task with an unclear project can offer project buttons when the relay peer
  supports that choice. Without the negotiated choice capability, it asks,
  "Which project should receive this task? Please resend the full request with
  the project name." An owner's earlier request reaches the seat once the
  project is named, and a target can carry a project of its own. Relay prompts
  give the owner's time zone and local message times
  ([#4657], [#4691], [#4720], [#4751], [#4927]).
- **An owner's relay request continues on another account** when Codex refuses
  it for quota before any action, if the project's pool has an account with room
  ([#4837]).
- **Learned memory profiles keep a private Git history.** In the memory
  window you can create a profile on this machine, choose which rules to
  leave out, record changes, read the history and save a copy to a file.
  Sync with a private remote is available through the API. A public remote
  is refused. `delegatus memory-profile format` prints the file layout
  ([#4698], [#4713], #4900).
- **Connect Claude to Delegatus over MCP.** With OAuth you can grant read-only
  access, allow project actions such as creating tasks and answering forms,
  or grant access to the full set of tools. The connector acts within the
  permissions of the member who authorized it (#5178, #5191, #5233, #5343).
- **Agents can follow an attached video.** GPT-6.3 Astra can watch it
  directly. Other Codex models receive key frames and audio or a local
  transcript. Claude receives the frames and transcript (#5139).
- **Year in Delegatus** looks back at your busiest day, longest streak,
  agent-hours, models and tokens from local activity (#5336).
- **Hide an account you no longer use.** It leaves the pickers and waits
  under Inactive with its project assignments intact. Show it again or
  sign in to bring it back. The default account stays visible (#5224).
- **Telegram group history is optional.** In Telegram settings you can
  save messages a paired clone sees in a group you belong to, including
  replies and topics. Each group starts with this off (#5140).
- **Server health checks can send a one-line Telegram alert** to one
  configured chat with a dedicated alert key (#5194).
- **A project can let GitHub CI decide publication checks.** The setting starts
  off and is set through the API. With it on, publication still checks privacy
  and whitespace on your machine ([#4711]).
- **Download the macOS and Debian or Ubuntu installers** from the project
  site's install section, alongside the first-run instructions (#5175).
- **GPT-6.3 Astra is selectable.** The supported Codex CLI versions are
  0.175.0, 0.177.1 and 0.178.0. Claude Code support reaches 2.1.337
  (#4968, #4977, #5139).

### Changed
- **Update skips a failed or unfinished build.** The Update button and
  automatic updates each look back over the last eight commits on `main`
  for the newest one that passes their checks. Automatic updates stay on
  while they wait. Managed installs still require a verified revision
  ahead of the installed one ([#4855], #5275).
- **OpenAI dictation shows your words while you speak.** Speech before the
  connection opens is kept, and you can edit the draft as text arrives.
  After a dropped connection, the composer tells you how much audio is
  missing from the text and whether it was saved. "Retry transcription"
  uses the saved recording (#4969, #5290).
- **One token badge covers every engine on a task.** Hover to see the
  breakdown by model and what the same work would cost at API prices.
  Token reports count Legatus separately (#4983, #5344).
- **Seats can rotate by age.** With auto-rotation on, a conversation
  rotates when idle after six hours by default. Set the age to zero to
  disable this limit. Delegatus also learns when Claude compacts a seat's
  history so it can rotate earlier next time (#5309).
- **The visual critic compares matching screens** when the brief names a
  design reference and checks for twelve recurring design problems (#4973).
- **Lane pull requests open as drafts** until required checks pass.
  A ready pull request stays ready. The merger can put compatible reviewed
  changes through one full run together (#4966, #5105, #5131, #5174).
- **Telegram bots and clones send MP4s as playable videos.** You can
  allow a chat without giving an agent an alias. The report group picker
  shows chat pictures (#5135, #5208, #5289).
- **Relay requests can go straight to Legatus.** A verified owner's
  explicit project choice stands. In a guest chat the agent sees the
  message you replied to and recent messages. The external relay uses
  the Codex Cloud account's default service tier (#4850, #4854, #5203,
  #5288).
- **Agents send Telegram files directly to allowlisted chats.** The owner
  confirmation page is gone, including the remembered approval. Excel workbooks
  with formulas and other calculated content go through regular inspection. A
  detected credential normally blocks the send and tells the agent the
  class and line. On the operator's explicit order, the operator or a
  current seat can send a secret as a document to the paired owner's
  private bot chat. The audit records who sent it and the
  credential class without the secret ([#4753], [#4853], #5255).
- **"Needs you" lists only forms that wait for an answer:** decision and
  prototype rounds and secret requests. A stopped lane wakes its project's seat
  and says so in grey on its card. The paid "Asks you" classifier, its switch
  and its key settings are removed ([#4884]).
- **A finished agent reads as done.** The red "agent inactive" banner and its
  buttons are gone; sending a message brings the agent back ([#4679]).
- **Under the default advance policy, a spent review budget allows one last
  fix.** When that fix passes and the eligible lane completes, its head is
  merged automatically once the required checks are green. Findings from
  the exhausted review stay on the lane for a follow-up task. With
  `stop-after-fix`, the lane waits for your review in `needs_review` only if
  the final fix changes the head. An unchanged head moves on automatically.
  With `park`, the lane reaches `needs_decision` first ([#4701], [#4890]).
- **Merge batches land on reviewed heads and green required checks.** The local
  test gate is now optional ([#4479]).
- **Skipping a stage can name the exact commit to accept,** and the next stage
  starts only on the verified revision ([#4904]).
- **Sign in with ChatGPT works without a client ID.** If your browser runs on
  another machine, paste the address it lands on to finish ([#4724]).
- **Delegatus keeps its CPU and disk priority** under custom service names and
  over agents in Docker, and System warns when the settings are missing
  ([#4709]).
- **A deploy blocks on latency only for a confirmed, noticeable doubling.**
  Smaller misses are recorded as notes ([#4723]).
- **The orchestrator and Legatus cards can be dragged taller than the window,**
  and arrow keys resize them ([#4740]).
- **The compact disk meter fills by used space,** like memory ([#4705]).
- **The relay service can tell a Delegatus status notice from an agent's
  reply,** when it supports that marker ([#4825]).

### Removed
- **Fish Audio is no longer a read-aloud provider.** A saved choice falls
  back to the default provider. The saved key stays in Settings → Keys
  (#5219).

### Fixed
- **Message delivery.** The composer checks the original receipt before
  offering a resend and clears the warning after confirmation or
  acknowledgement. Queued pictures travel with their text, and messages
  sent to a busy seat survive context compaction (#4976, #5101, #5154,
  #5269, #5323).
- **Seats pick up waiting work.** Urgent Legatus messages reach an idle
  seat between ticks. A replacement inherits queued messages, long
  handoff notes arrive in full, and a lane that stops on another question
  wakes its seat again (#4752, #5116, #5165, #5201, #5238, #5329).
- **Restarts and interruptions.** A web restart leaves a working seat and
  its background commands running. Interrupt stops a long Claude turn,
  and a restored state directory can recover interrupted work
  (#5133, #5179, #5181, #5190).
- **Boards and attachments.** Typing stays responsive during scans and
  board updates resume after a shared worker drops its last snapshot.
  Workspace members can open the whole album on a task and the files
  and pictures in its conversation (#5166, #5170, #5182, #5184).
- **Telegram replies stay with the form you replied to.** Questions and
  report sections are spaced apart, and a misleading link label stays
  plain text. A clone retries a rate-limited send (#5111, #5244, #5294,
  #5328).
- **Read-aloud continues after a temporary failure on one passage.**
  Ambient call audio keeps playing when you lock an iPhone (#4978, #5097).
- **Account limits still refresh with automatic switching off.** Generated
  invitations, phone links and review links use the public address set
  with `DELEGATUS_PUBLIC_ORIGIN` (#4921, #5198, #5230).
- **Document previews explain the file type limit.** Evidence folders
  allow image previews only. Opening a text report there now says
  "This file type cannot be previewed". You can open the report from
  the project checkout or stage scratch ([#5199], #5200).
- **Pipeline cards show the next configured engine after an override.**
  Auto-merge names missing checks, and a final fix accepted after the
  review budget runs out reaches publication (#5147, #5113, #5305).
- **A launch interrupted during setup can be retried.** A delivery
  receipt protects a stage that already received its work. Due retries
  get a turn even when new launches are waiting (#4353, #5239, #5284).
- **Lessons from corrections keep their review credit** through duplicate
  submissions and undo. Stages without a role also get instructions to
  record corrections (#4677).
- **Disk cleanup resumes interrupted passes** and reclaims expired stage
  folders after a move. If a file scan hits its memory limit, the previous
  catalog stays available (#5022, #5095, #5176, #5195, #5213).
- **A failed update can reuse or rebuild its release directory.** When
  checkout cannot proceed, the panel explains why. A rehearsal that could
  not reach a verdict is marked for retry (#4972, #5145, #5275).
- **Stuck and refused agents.** A Claude API request that stalls is reported,
  and on Linux an explicit resume recovers it; a Codex turn that is sleeping on
  purpose stays alive; a failed suspended stage can be retried; a resumed Claude
  stage can still report after a restart; a stage the provider refused for good
  releases its idle host ([#4694], [#4827], [#4876], [#4894], [#4939]).
- **Launches and account readings.** Retrying a launch call returns the agent it
  already started, a refused database write keeps the cleanup proof, a failed
  probe no longer signs a Codex account out or drops its quota hold, and a first
  activity read after a handoff answers with what is pending ([#4856], [#4887],
  [#4888], [#4895]).
- **Pipelines keep moving.** Lanes that start together provision; waiting for
  CPU or a controller slot no longer fails or parks a passed stage; an
  environment-only publication repair keeps the review; a prototype fix returns
  to the visual critic; stage integration waits for ruleset checks; temporary
  dependency folders stay out of commits; an ended attempt can no longer commit
  ([#4676], [#4708], [#4711], [#4715], [#4732], [#4781], [#4820], [#4859],
  [#4863]).
- **Delivery and issues.** Auto-merge now works in a private repository on the
  GitHub Free plan once the target branch declares its required checks in
  `.delegatus/required-checks.json` and they pass on the reviewed pull request.
  An issue stays open when a successor lane delivers only part of it ([#4662],
  [#4886]).
- **Board and seat tools.** Archived lanes answer to their id without false
  unmerged-work reminders, `list_pipelines` and `list_tasks` return the asking
  project's rows with working pages, a long `update_task` append is stored once,
  and a Turbo window stays tied to the autonomy period that authorized it
  ([#4870], [#4874], [#4877], [#4878], [#4880]).
- **Deployments.** The handoff waits for the successor's claims and counts only
  work still owed, a short commit prefix is accepted, a bootstrapped runtime
  host loads the current service settings, and a refused rehearsal names the
  condition that failed ([#4693], [#4696], [#4700], [#4764], [#4860]).
- **Stage scratch is reclaimed,** including expired folders that timed out on an
  earlier pass ([#4703], [#4873]).
- **Legatus.** It can open every form it may answer, its wakes carry the
  questions, an oversized form keeps its reference, a cited rule is followed
  through rewrites, and its prompt no longer asks for a worker verdict
  ([#4737], [#4738], [#4750], [#4829]).
- **Telegram and relay replies.** Owner replies to forms and reports reach the
  relay; an answer holds the reply without the agent's progress notes; service
  notices stay out of groups; a clarification and the messages you point at are
  passed on; mentions and links render; a decision form arrives as plain text
  when your paired relay bot clone can send text and lacks rich sending
  ([#4670], [#4733], [#4819], [#4865], [#4879], [#4929]).
- **Ordinary and large Excel workbooks pass Telegram inspection** ([#4817],
  [#4832]).
- **Learned rules you accepted through a form survive curation,** and the memory
  panel no longer repeats its reads ([#4695], [#4907]).
- **Interface.** Attached pictures stay visible on the phone and readable after
  sending; the phone's "Needs you" sheet scrolls over its cards; agent mapping no
  longer reports "not connected" while accounts load and opens inside Settings;
  a refused secret destination names the allowed folders ([#4668], [#4729],
  [#4754], [#4782]).
- **The macOS app can use the microphone** for dictation ([#4805]).

### Security
- **An automated Telegram Business reply cannot start work as the owner.**
  Messages from linked seats name their source installation and carry no
  local Legatus approval (#5162, #5332).
- **Relay owner answers with a truncated or unmasked credential are refused**
  ([#4866], #5150).
- **Team members see Legatus history, search results and form media only for
  projects they can open** ([#4829], [#4845]).

### Maintainer notes
- **Dedicated runners** can take publication checks, builds and recorded runs.
  Queue time is credited to the check budget (#5156, #5185, #5188, #5192).
- **Publication and CI.** Pre-push runs at most four test runners and reuses its
  plan across CPU admission; the publisher is ready for privacy-scan admission;
  squash attribution is verified against the merged PR; tracker audit installs
  and release tarball downloads retry; README pictures are bound to one capture
  run; the macOS disk image gets an explicit size; deployment performance cases
  run on the pull requests that affect them ([#4687], [#4742], [#4758],
  [#4765], [#4776], [#4861], [#4885], [#4905], [#4909]).
- **Tests and the project site.** Coverage for role-memory dispatch, pause and
  resume, queue deadlines and replacing a gone orchestrator, and the site's
  installation counts include history again ([#4790], [#4864], [#4868],
  [#4901], [#4906]).
- **Documentation and design notes.** The README explains how Delegatus works
  through one example with diagrams. Design notes cover onboarding explainers,
  memory profiles, a New agent window, one-command install and separate Docker
  cgroups ([#4699], [#4706], [#4721], [#4730], [#4747], [#4836], [#4911]).

## [2.7.0] — 2026-12-02

### Added
- **Legatus can answer seats' decision forms, behind one switch that starts
  off.** Settings → Roles and the setup guide's Orchestrator step show "Legatus
  answers forms". Only the owner changes it, and the server records who changed
  it and when. While it is off, Legatus answers nothing; a project seat whose
  own autonomy setting is active can still decide eligible forms through its own
  decision path, which this switch leaves alone. While it is on, the
  installation's Legatus seat answers eligible waiting forms with
  `legatus_decide`, usually with the recommended option, after reading role
  memory; an answer you give first stands. Forms tied to a native association,
  secret requests, variant reviews and forms already settled stay with you.
  Each Legatus answer is authored as Legatus, delivered through the usual seat
  decision path and kept in a log of up to 2,000 entries read over 90 days.
  Legatus has its own role preset and a service project, starts on request,
  wakes every 30 minutes (at least 5) and on form and operator-launch events,
  and a project seat's message reaches it at its next wake or as an urgent
  queued delivery ([#4535], [#4688]).
- **Claude Code, Codex and Antigravity install with a button.** On a Linux
  install on x64 or arm64, the owner's setup rows offer Install. Claude Code and
  Antigravity use the vendor's script: a bounded HTTPS download with every
  redirect checked and the SHA-256 recorded, then the installer runs for at most
  five minutes with its own process group and none of the Viewer's settings or
  keys. A Viewer restart takes over a running script install. Codex installs a
  pinned package and checks it with a compatibility probe; it records no script
  hash, and a restart marks an interrupted Codex install failed, so press Try
  again. The row shows the step and seconds with Cancel and Details, and a
  failure shows its reason, Try again and the command. Team members,
  containers, staging releases, macOS and Windows see the command to run
  instead, and a Linux architecture other than x64 and arm64 shows that the
  vendors publish no build, with neither a button nor a command ([#4645]).
- **Windows and WSL 2 setups get further.** On native Windows the Claude Code
  and Codex install prompts check for a WSL 2 distribution, run
  `wsl --install` (or `wsl --install -d Ubuntu`) when it is missing, cover the
  approval prompt, a reboot and first-run setup, then continue inside WSL 2. A
  Viewer inside WSL 2 creates projects in Windows folders: the folder picker
  lists the Windows drives, and a pasted `D:\projects\app` becomes its Linux
  path. A pasted `\\wsl$\…` share converts only when it names the Viewer's own
  distribution; another or an unidentified distribution stays as typed
  ([#4610], [#4612]).
- **Agents can ask for a secret without seeing it.** The project's seat and the
  agents it launched call `request_secret`, and `read_secret_request` shows the
  request's state; the seat reads its whole project. The request, its receipt
  and the outcome message carry no value: the operator enters it in a Delegatus
  card, and Delegatus writes it to the destination file under the operator's
  identity. An agent of the project with access to that filesystem can read the
  saved file, as the card says. Delegatus tries to notify the requesting agent
  with one fixed message when the request is entered, declined or expired; when
  that agent's stage has settled or it is unreachable, the project's current
  seat gets the message instead. Delivery is recovered after an interruption and
  ends after three failed attempts ([#4659]).
- **Celestia clones are created through MCP, with portraits.** `relay_clones`
  lists clones, creates the Telegram confirmation link, follows or cancels an
  open request and sets or clears its portrait. It can generate candidate
  portraits in the background and apply the chosen one. The clone card shows the
  agent's request with the portrait, expiry, Telegram link and Cancel, then the
  outcome ([#4648], [#4656]).
- **Two installs link with one confirmation.** The accepting install's operator
  opens `/links/authorize` and presses Link; both sides show the same
  eight-character match code, and the connecting install collects its code with
  a secret it kept. The Linked installs dialog picks the role from the address,
  re-checks a stale address when it opens and shows a corrected Caddy and nginx
  configuration beside a blocking proxy fault ([#4649]).
- **Resources shows CPU load next to memory.** A CPU row after RAM reads "load
  5.8 / 24" (the one-minute load average over cores), turns amber at 70% of
  the cores and red at 100% (on ten cores, amber from a load of 7 and red from
  10). A Windows host shows no row ([#4615]).
- **Stopped lanes stay in view.** A lane stopped for more than 6 hours comes back
  to its seat with its age and reason, then daily, plus a daily list of lanes
  stopped over 24 hours; paused lanes are raised and labelled. The stopped age appears on the Gantt chart and in Needs you.
  An agent's third and fourth due-date moves need a step, and a fifth is refused
  unless the write finishes the task; the operator's own moves have no limit. Board maintenance, on by default, closes
  lanes whose work is already on the base or that stood idle for 14 days, and
  sends the rest to the seat as one list; branches and worktrees stay. It never
  closes a lane the operator paused, a lane paused until an account-usage or
  future-date resume condition, a lane waiting on a decision form, an automatic
  retry, a running agent or an operator hold. A lane an agent paused with none
  of these can be closed once its work is on the base or it has gone idle
  ([#4642]).
- **`DELEGATUS_ALLOWED_HOSTS` admits more Host names on a keyed Viewer.** Entries
  are separated by commas, semicolons or spaces and must be literal names;
  wildcards are ignored ([#4624]).
- **The System panel shows the background work, and the disk cleaner has a
  switch.** Settings → General turns the automatic disk cleaner off and on while
  Delegatus runs (`LLV_CLEANER=off` still overrides it). The System panel lists
  the disk cleanup worker, the file scanner, the account-migration check and
  release cleanup with their CPU, memory and how each job last ended ([#4558]).

### Changed
- **Disk cleanup stays out of your way.** One sweep worker per install does
  every filesystem walk, at low CPU and disk priority, under memory and time
  caps. Under stable disk pressure, a cleanup pass that fails without removing
  anything waits 1 h, 4 h, 16 h, then 24 h on successive failures. Worsening disk
  pressure can end the wait early. A pass that cannot read the running processes
  stops before walking anything ([#4558]).
- **Eligible Telegram messages try the paired clone first.** Private chats use
  the install's own clone, and a review goes out as ordered rich
  messages of up to ten attachments each. The preview carries at most 50 frames,
  however many the review holds, and links to the full review. A definite refusal
  records its destination and reason before falling back to the receiving bot.
  An uncertain send keeps its original key for recovery and does not fall back
  ([#4644], [#4663]). A seat
  sign-in notice goes only to the owner's private chat through the verified
  clone, waits in a durable queue while the route is unverified and survives a
  restart without a duplicate post ([#4660]).
- **The Viewer keeps its CPU and disk priority over agent work across
  restarts and upgrades.** On Linux with systemd, service setup, launcher
  replacement and checkout switches install and verify the user drop-ins that
  weight the Viewer 1000/1000 and the agent slice 20/20, and System shows the
  kernel's readback ([#4647]).
- **A seat's link to an address a solo install never linked waits for your
  answer.** The form allows the link only when you pick Allow; Agent, Skip and
  free text allow nothing, and "Do not link" is the recommended answer.
  Addresses with a record behave as before. On a team install the owner always
  answers the form, and the form recommends confirming ([#4650]).
- **Delivery and controls read the central agent facts.** Send, steer, inject,
  interrupt, answers, idle fences and native queue routing consume one set of
  host facts, and native writes recheck ownership, turn and request identity at
  the moment of the write ([#4205]).
- **Compact System groups disk warnings by filesystem.** Volumes that share a
  device ID collapse into one row. As an approximate fallback, volumes with
  different device IDs that report the same total capacity and free space within
  a tolerance (the larger of 1 GiB and 0.5% of the capacity) also share a row, so
  two separate disks that look alike can be merged. Each row shows the lowest
  free space and the highest severity of its volumes ([#4680]).
- **Reviewers and fix rounds block on latency only at twice the base or more, or
  when users would feel it.** Smaller misses are noted in the pull request. The
  fix-round guidance, the deployer role and the pipeline spec description carry
  the same rule ([#4632]).
- **Stages share the machine's package caches.** Full-access stages keep the
  Bun, uv and Go module caches in use instead of filling their own scratch, and
  when an attempt releases its scratch root, the accounting queues a new
  measurement for a later sweep, and an incomplete sweep can defer the full
  reading again ([#4566]).

### Fixed
- **Team members' images reach the agent.** Uploads from the composer and the
  task form are open to project members, and the text no longer goes out
  without a picture that failed to upload. A shared project chat limited the whole
  JSON request, pictures included, to 16 KiB, so an inline image of about 13 KiB
  already exceeded it. The request envelope is now 80 MiB, and each image keeps
  its own size and type limits; each conversation and project is authorized
  before dispatch. A failed attachment
  keeps the draft, shows its error in English and Ukrainian and blocks sending
  ([#4638], [#4682]).
- **A packaged install verifies its agents' Viewer capability again.** The
  bundled MCP task worker runs from the built bundle outside a checkout, so
  launches no longer fail with `caller-identification` ([#4623]).
- **Structured host recovery survives a reboot that renumbers the state disk.**
  The interruption markers leave the device number out, so a WSL 2 restart no
  longer refuses them forever and messages leave "Still can't tell whether this
  message was sent" ([#4622]).
- **Large linked boards sync again.** A busy receiver answers `503 busy` and a
  changed sharing list answers `409 sharing-changed`; the sender retries after
  0.25, 1 and 3 seconds. A refused page names the failed limit in the
  `x-delegatus-limit` header and the link row shows it ([#4649]).
- **Voice calls ride out short drops.** Failed polls retry at a capped backoff
  while the media stays healthy: 20 seconds of failed polls keep one provider
  session and continuous audio with no cut. A media (ICE) interruption of about
  3 seconds keeps the provider session, with one interrupt and one resume line;
  one past five seconds replaces the call automatically with the playback
  position kept ([#4655]).
- **Relay owner handoffs and answers.** An owner's explicit request to pass
  work on reaches the project seat ([#4617]), and on the verified reply paths owner answers carry only the
  user-facing reply, with commentary dropped ([#4607]). A native first turn whose
  send was uncertain and whose transcript echo was confirmed can still pick an
  earlier assistant message as the answer; that case is follow-up work.
- **Auto-merge counts a passed terminal review that has no fail edge**
  ([#4654]).
- **The deployment check follows a renamed GitHub repository.** Artifact
  evidence follows up to three redirects on `api.github.com` within one
  15-second deadline ([#4685]).
- **The release watcher recognises a merged release PR whose title has a
  suffix** and settles a preparation once a published tag covers its cut
  ([#4658]).
- **The orchestrator panel finds its seat transcript outside the board window,**
  on desktop and phone ([#4371]).
- **Sweep helpers honour their deadlines.** The deadline sent to a helper was
  read on the helper's own clock, which under Bun starts at zero, so on a
  long-running Viewer a helper believed it had hours and was ended mid-walk
  ([#4558]).
- **Finished stage scratch is cleared beside large open checkouts.** The proof
  that no open checkout links into a scratch folder resolves each shared link
  target once, so it finishes within a folder's time window ([#4558]).
- **The spend popover opens without hanging a busy board.** Placement reads only
  visible subtrees, runs in short slices after the opening, and an open popover
  no longer closes when the column widens under the pointer ([#4631]).
- **Board and phone layout.** Narrow shelf columns keep lane titles, state words
  and counts readable ([#4613]); a phone card's Undo takes its own row
  ([#4666]); a one-line option in a decision form sits in the middle of its row
  ([#4608]).

### Security
- **A seat's link to an address a solo install never linked needs the
  operator's Allow** before anything is claimed or shared. On a team install the
  owner answers every such form ([#4650]).
- **On guarded writes, an Origin that a request supplies must match its extra
  Host name.** The check runs on API writes through the proxy and directly on the
  streaming and composer-upload routes, memory search open, the memory hook and
  v1 peer pairing. Ordinary reads are not checked, and requests without an
  Origin stay available to non-browser clients ([#4624]).
- **Unsent team member uploads stay with their uploader.** An image still in a
  composer can be read or attached only by whoever uploaded it. Once a task of a
  project holds the image, any member with access to that project can read it
  and attach it to their own task. A streamed upload must come from the sender
  ([#4638]).
- **Dependencies.** `ws` moves to 8.23.0. The Sigstore provenance libraries are
  pinned to `@sigstore/bundle` 4.0.0, `@sigstore/tuf` 4.0.2 and `@sigstore/verify`
  3.1.1. These pins remove `tar` and preserve the production cut's Node support.
  The package dependency graph resolves `cross-spawn` 7.1.2 without an override.

### Maintainer notes
- **Synthetic candidate performance.** CI measures each release artifact once
  with the synthetic scenario and publishes evidence bound to the commit and
  tree; managed installs verify that evidence and rehearse their own state,
  readiness, rollback and live-work handoff locally (#4286, [#4653]).
- **Publication and CI.** The touched-test comparison matches base failures by
  test name, retries incomplete files and counts repeated parameterized
  identities ([#4606], [#4621]). Test fixes: the macOS newcomer rehearsal
  ([#4620]), the deployment list RPC sequence ([#4661]), tests that no longer
  reach loopback ports they never opened ([#4652]), test order for answer sizes
  and workspace access ([#4639]), the controller restart test's detached pushes
  ([#4633]), the Claude reducer deadline ([#4686]) and the memory open route's
  Host header ([#4646]).
- **Design and investigation notes.** Portable, versioned memory profiles
  ([#4684]); keeping the tab's main thread free on large boards ([#4651]); live
  charts, diagrams and tables in the conversation feed ([#4641]) and interactive
  UI in chat ([#4640]); urgent and non-urgent tasks ([#4637]); the seat change
  feed ([#4629]); voice starting work in other projects ([#4611]); Telegram entry
  for linked team members ([#4614]).

## [2.6.0] — 2026-11-30

The `v2.5.0` tag already contains twenty-seven of the pull requests listed
below: [#4461], [#4516], [#4532], [#4533], [#4542], [#4551], [#4552], [#4553],
[#4555], [#4556], [#4557], [#4563], [#4564], [#4565], [#4569], [#4570],
[#4571], [#4573], [#4575], [#4576], [#4577], [#4578], [#4580], [#4582],
[#4583], [#4585] and [#4592]. They merged after the 2.5.0 release cut and
before its tag, so the 2.5.0 notes do not list them and this section does.

### Added
- **Setup opens on a welcome, and Accounts is one row per agent program.** A
  first-run guide with no settled step starts with a welcome that lists the
  agent programs found on the computer and asks one question; "Continue with
  these" settles Accounts and opens Project without storing anything else. The
  Accounts step shows a row per program with a status dot, one state line and at
  most one action, the sign-in block under the row, and one "Check again" beside
  the heading. Its footer reads "Continue without an agent" until an agent
  account is signed in, and on a Windows host the rows show PowerShell commands
  and say that Codex needs WSL 2. Escape with a status popover open closes the
  popover instead of the whole guide ([#4536]).
- **Each account row draws its weekly burndown behind it.** A dimmed line of the
  remaining quota and a dashed even-pace guide, drawn from the same history as
  the burndown popover; a row for an inactive account also gets a faint filled
  area under the line. Rows with no series, a single sample,
  a failed read or no weekly window look as before ([#4570]).
- **Legatus remembers the operator's decisions.** The scheduled memory curator
  reads up to 50 answered decision forms and delivered operator messages per
  pass and writes abstract rules for the role's memory through the existing
  privacy checks. The rules window shows who authored each rule. Legatus
  receives its role and cross-project memory when it launches or rotates, and it
  may cite one active rule that its conversation received or opened ([#4532]).
- **A deployer launched by the project's seat can deploy.** A deployer started
  by the project's designated seat, or by the operator's own session, with the
  deploy confirmation gets a grant bound to its launch, one approved commit and
  the Viewer's own project. It expires after six hours, and the deployer uses it
  through `deploy_exact_sha`; every other caller keeps the earlier refusal. The
  deployment record names the launch and who issued the grant ([#4590]).
- **Office documents go through the paired relay like PDFs.** Documents sent
  through a paired Telegram relay now include Word, Excel and PowerPoint files
  when the relay advertises their types. When a relay that supports files cannot
  send one, the refusal names what stopped it (the missing method, the type, the
  size limit or the chat right) instead of a generic message. A relay that can
  send text only still gets the generic file-unavailable message ([#4555]).
- **Voice calls share one audio channel with the event sounds.** During a
  Voice Delegatus call the event sounds wait while either side is speaking and
  for 300 milliseconds after, within the existing 15-second queue bound; step
  and launch sounds stay silent, and other sounds play at half volume. The call
  tones use the same channel and follow the master sound switch ([#4603]).

### Changed
- **"Needs you" counts and lists only the forms that wait.** The header, the
  panel, the tab title, the rail and the phone badge and sheet show decision
  forms, the update decision, parked pipelines and the worker questions of
  projects without a seat. "Done" items no longer appear there or count, and
  a zero count shows no number. The board's waiting filter keeps the full queue
  ([#4533]).
- **Agent commits use the installation owner's GitHub noreply address.** Stage
  launches, settlement, reconciliation, workflow merges and automatic PR base
  updates use it for both Git identities, including in repositories with a
  checked-in privacy policy. Settings → Privacy switches the Delegatus co-author
  trailer on or off; it is on by default. Creating a commit or publishing a
  pipeline stops with sign-in instructions while the owner's account is not
  resolved ([#4516]).
- **Group photos forwarded by a compatible relay reach the relay agent within
  the sender's rights.** When the paired relay forwards the photo of a group
  mention or reply, it is delivered to the relay agent for members and owners;
  group intake on the relay's side is a separate dependency. A member's turn cannot open owner-only sessions and does not see
  owner-only tools ([#4313]).

### Fixed
- **The card spend popover is placed away from the controls around it.** It
  prefers a position clear of the orchestrator seat, the card's own title and
  state line, the board's tab row and the card's buttons and chips ([#4571],
  [#4582]). Column header text is not always clear: on a crowded board, for
  example at 1440×900 with the seat open, the popover can still cover part of a
  header's text.
- **The task chart scrolls steadily on touch screens.** A held touch gesture no
  longer ends after eight seconds of silence, the list keeps a fixed height
  during a gesture, and a drag on the strip below the last whole row scrolls the
  list. A mouse wheel over the chart scrolls the page first, downward only,
  until the chart's bottom is in view ([#4573]).
- **Decision forms keep their full ids in Waiting holds.** Waiting routing and
  hold writes use exact form references. A one-time startup migration rewrites a
  historical eight-character reference only when it names one older form in the
  same project (and the same task for a task form), after a SQLite backup and
  with its receipt committed together ([#4584]).
- **Small defects in the README frames.** The shell command's copy button sits
  after the command and the output's button at the output's right edge, with a
  44-pixel target on touch screens. A phone-board card shows its working count
  once. A finished conversation uses the regular message placeholder, and
  Codex session notes omit empty fields ([#4602]).
- **Receipt replays are bound to the caller and the project.** A saved receipt
  is replayed only for the same caller, project, tool and arguments, and a
  foreign or unbound receipt reveals no stored answer. `seat_tick_settings`
  reads the caller's own project when none is named ([#4542]).
- **A recorded-check owner can read its own receipt** through the workspace
  fence: the originating conversation, or the current retry of the same stage in
  the same lane, while it has access to the project ([#4597]).
- **Upgrades recover more reliably when the install is busy.** While another
  step holds the upgrade's bookkeeping, the running server now waits for it
  within a five-second limit instead of freezing for about thirty seconds, and a
  lock left behind by a process that stopped before finishing it no longer
  holds other work until it times out ([#4569]). When the old release cannot
  step down at once, it retries within a limit and names what blocked it if it
  gives up, the startup status says whether a retry is scheduled, running or
  stopped, and the pre-promotion check refuses a release whose retry has stopped
  ([#4576]). The old release's last save before the handover no longer rewrites
  the database layout, so an upgrade no longer rolls back for that reason
  ([#4580]).
- **Pipelines recover from more stuck states.** A passed stage whose worktree
  head moved parks for a decision instead of publishing the stale commit
  ([#4552]). A passed stage settles its preserved head when another lane takes
  over branch ownership, and the error names the competing lane ([#4553]). A
  launch that failed before it dispatched, with no conversation, host or first
  message, is retired by the engine, and `retry-stage` starts a fresh attempt
  with or without a launch id; a launch that may have dispatched keeps the
  earlier refusal ([#4598]). A failed launch that never materialized no longer
  holds the deploy launch-setup gate ([#4563]).
- **A group relay answer arrives whole after an owner handoff.**
  The relay delivers the full multiline answer within the negotiated format and
  size limits, and sends a short acknowledgement only when the handoff was
  accepted and the turn ended without an answer ([#4604]).
- **A task's conversation stays in the address, and the phone's ‹ control closes
  a chat for good.** Opening a conversation from a board tile on desktop records
  it in the address, so a reload reopens it and closing it restores the board's
  address. On the phone, leaving a chat with its ‹ control takes it out of reach
  of Forward; the browser's own Back and Forward buttons still reopen the chat
  ([#4591]).
- **Stage scratch is reclaimed when the attempt ledger is over its cap**,
  whatever the free space. Finished roots are retired oldest first. Early
  reclamation applies once their whole lane has ended and their tree has been
  idle for three hours; a finished, unprotected attempt in a lane that is still
  open keeps its ordinary 24-hour expiry. The cleaner's report stops counting protective holds
  as errors ([#4556]). Stage test runs get a
  temp root outside hidden directories, so document tests no longer refuse the
  stage's own scratch ([#4557]).
- **Agent commit trailers are written once, with single angle brackets.** The
  generated hooks join adjacent trailer paragraphs, remove duplicate credits
  and respect the co-author setting ([#4586]).
- **CPU admission lets a nested gate reuse its ancestor's slot** and no longer
  blocks the queue head; eligible peers in the same effective priority class
  with equal caps keep their first-in, first-out order. A waiter that can start
  only in an occupied slot may be passed by a later waiter eligible for a free
  slot ([#4592]).

### Security
- **A spawned agent can no longer request or cancel a deployment over HTTP.**
  `POST`, `PATCH`, reconcile and `DELETE` on the runtime deployments routes
  refuse a request whose capability resolves to an agent conversation with
  `403`, including on an install without an access key. Operator requests and
  requests without a capability behave as before ([#4590]).
- **Receipt replays cannot cross callers or projects** ([#4542]).

### Maintainer notes
- **Publication and CI.** The pre-push touched-test comparison classifies a
  failure reproduced on the merge base as pre-existing, and the runner's
  lifetime fixture waits for the runner to exit ([#4527]). The provisioning
  smoke test waits for the first stage attempt ([#4551]).
- **Delegatus benchmark.** An offline harness with neutral task packages and
  launch gates; its generated evidence is marked harness-only, and its launch
  gates stay closed until they are verified independently ([#4565]).
- **Private stats page.** The landing site's `/stats` page gets its own passkey
  sign-in and a Durable Object metrics store, with its design in
  `docs/design/stats-private-login.md` ([#4461]); a redundant worker-first route
  that blocked its deployment is removed ([#4564]).
- **Documentation.** The README discloses every input a Voice Delegatus text turn
  sends to ChatGPT and states its API-key fallback, private replay and
  pending-rotation resume exactly ([#4575], [#4577], [#4583]); the README
  pictures were recaptured with verified provenance ([#4585]); and the 2.4.0
  notes and README were corrected ([#4600], [#4605]). The Guide names the Needs
  you tab and describes the pipeline picture as it is ([#4578]). Two comments
  about the Antigravity account boundary point at the shipped code ([#4596]).

## [2.5.0] — 2026-11-28

### Added
- **Task cards estimate the subscription share and the API price.** Cards show
  the task's tokens, an estimated share of the plan's limit and what the same
  tokens would cost at API prices. Most tasks used to read "unknown" because a
  day's measured rate was erased about two days later and every figure was
  marked as a lower bound. Rates are now kept and the Claude 20× tier is told
  apart from the 5× tier. With no current plan report, a task uses the last plan
  recorded in the account's history, and with no known plan it shows no share.
  A known plan whose measured days do not cover a task falls back to the plan's
  budget table for the rest, and "≥" appears only on a task that started before
  counting began ([#4427]).
- **Sign in with ChatGPT for Voice Delegatus.** The owner can connect a ChatGPT
  plan from the Keys section, and eligible text turns of the voice backend run
  on the plan instead of an API key. When the plan call fails for a reason other
  than a policy denial or an ineligible plan, the same request is resent to the
  API key, but only while the call still allows it and the API-key budget admits
  the request; a refused budget sends no key request. Voice settings show the
  reason for the switch to the key, and the key model's output goes through the
  normal reply handling, which can replace it with an application reply, for
  example when it claims a delivery that has no receipt.
  A policy denial or an ineligible plan stops the request with a blocked reply
  before any key call, so nothing is billed to the key. It stays
  off until the installation owner configures a client ID, and it is not
  available on Windows ([#4416]).
- **An agent's HTML evidence report opens in the preview.** The report renders
  in the sandboxed frame. Scripts are denied and inline styles work. Linked
  stylesheet files load from the report's own folder, except when the Viewer is
  reached through a literal IPv6 loopback address, where only inline styles and
  embedded images apply. Source and download controls are hidden for it
  ([#4466]).
- **The Telegram relay understands more of a conversation.** A verified direct
  message from the owner, or from a requester trusted for the project, that asks
  for a task (the `/task` command, a request to create or file a task, or
  project work such as "fix …") creates one board task. The confirmation links to
  the card, with an open button on relays that support rich replies. A task
  request needs the installation's public HTTPS address to be set; without it
  the relay creates no task and asks for the address. An ambiguous request offers
  expiring project buttons on relays that support them, and otherwise asks the
  sender to name the project. Ordinary conversation creates no task. This needs
  the paired relay service to support it ([#4521]). Prompts show sticker messages with their emoji and
  description ([#4503]) and the quoted part of a reply together with external
  reply context, marked as untrusted ([#4515]).
- **Codex CLI 0.171.0 and 0.172.0 are supported.** The supported window is
  0.170.0 to 0.172.0. Protocol schema generation works behind the Docker
  command shim, and MCP elicitation requests, which every pin used to refuse,
  are accepted ([#4513]).
- **Disk and memory self-care.** Stage attempts keep their temporary files on
  disk ([#4517]). Expired scratch of stages that have no registry row is deleted
  by age and liveness, and sooner when free space runs low ([#4509]). Stray
  entries in `/tmp` and `/var/tmp` become eligible for removal once neither
  their contents nor their tracked metadata (modification and status-change
  times) have changed for the stray age, 12 hours by default
  (`LLV_TEMP_STRAY_MAX_AGE_HOURS` changes it). Age is one prerequisite: a
  process that references an entry keeps it, and pinned entries and entries
  under inspection hold are kept as well. The System
  panel and the seat's machine line warn when swap use passes 50 % or a `/tmp`
  held in memory passes 4 GB ([#4517]).

### Changed
- **Self-update waits while startup advances.** The Viewer reports completed
  database checks, registry slices and controller work, and the launcher fails
  after 90 seconds without Viewer progress (30 seconds for the runtime host) or
  at an absolute ceiling instead of a fixed 90 seconds. Errors name the phase and the last progress in English and
  Ukrainian ([#4524]).
- **A stage that Codex refuses as a cybersecurity risk continues.** The first
  refusal starts a fresh Codex attempt and the second moves the stage to the
  role's Claude equivalent at Opus. The count covers the stage's earlier
  attempts in the lane. The lane parks when that move cannot run or when the
  refused attempt's host cannot be stopped. When newer activity in the
  stage, such as an operator's turn, makes a relaunch unsafe, Delegatus cancels
  it and either lets that turn continue or parks the lane for a decision
  ([#4520]).
- **Onboarding.** While the setup dialog is open, the first-run install notice
  sits inside it, and with neither Claude nor Codex able to run, the
  orchestrator step says "Connect Claude or Codex first." with a link to
  Engines ([#4528]).
- **Typing in the composer is faster while another project is busy.** The
  composer and board rows ignore runtime events from other projects, and card
  handlers stay stable. In the benchmark, an in-page fixture of 1,710
  conversations at 4x CPU throttling with a neighbour project busy at six events
  a second, the median of five paired runs of the 95th percentile of key-to-frame
  time at 1440 px fell from 379 to 184 ms for the composer. Typing still lags
  under that neighbouring load ([#4545]). Preparing a registry snapshot seeks the journal
  bounds instead of scanning it, which cut the median from 36.8 to 26.3 ms on a
  100,000-row journal ([#4502]), and Decisions reads reuse one dismissal index
  per snapshot ([#4496]).
- **Resource reads stay responsive on macOS and Windows.** Cold process
  discovery runs off the event loop, and a pending Darwin response uses the
  latest memory sample ([#4506]).
- **The README and the privacy guide match the engines and the sign-in.** Stage
  engines now list Antigravity beside Claude Code and Codex, and the account
  limits are described per engine: Claude and Codex show the five-hour and
  weekly windows their plan reports, Claude adds per-model windows, Antigravity
  shows a five-hour window and Copilot its monthly allowance. Both documents
  disclose that the first ChatGPT sign-in for Voice Delegatus creates a
  persistent installation UUID in a private file in the state directory, reuses
  it on every later sign-in and sends it to OpenAI's sign-in service in the
  authorization request ([#4588]).

### Fixed
- **Rollback no longer leaves the previous release broken.** A restarted release
  waits up to 120 seconds for a deploy fence to clear and exits for a supervised
  restart when it does not, instead of answering 500 until restarted, a
  rollback allows the previous release several minutes to become ready, and the
  adapter's own refusal reaches the failure record ([#4538]). The candidate state check also
  finishes inside the readiness bound under load, because its worker runs at the
  Viewer's priority ([#4522]).
- **A rollback restores Viewer authority before it starts the previous
  release.** The release fence's checkpoint budget grows with the size of the
  rollback mirrors it has to write and stays inside the action's own deadline,
  and the fence is re-read at each quiescence poll, after the checkpoint worker
  returns and at each acknowledgement poll, and the checkpoint refuses to
  continue when it is no longer the one the rollback started from. The rollback
  captures the release target at its start and compares it again before it
  restores authority, and it publishes the previous release's authority and
  target first and verifies both again before and while it starts the previous
  release. For a SQLite-backed previous release, a running container is
  restarted only when its current container logs show the fence failure and a
  fresh request to it still answers 500; otherwise it is left running. A
  container whose identity cannot be verified stops that rollback ([#4587]).
- **Stage launches survive a deploy.** For a launch interrupted before runtime
  admission, one `retry-stage` action starts a fresh attempt only with durable
  evidence that the original launch never started: native setup never began, its
  admission owner is gone and that evidence is still retained. When the evidence
  is missing, for example after the journal was compacted, `retry-stage` refuses
  and keeps the original launch ([#4548]).
  A launch whose publication reply was lost is recovered from its durable
  receipt ([#4198]). Provisioning keeps a due retry's remaining time through
  disk, repository and pool holds and controller restarts ([#4460]), and installs
  and attests private dependencies in Bun workspace repositories instead of
  parking the lane ([#4523]).
- **Provider cuts and aliases.** A provider-cut stage attempt releases its idle
  host so retry and decision resolution work ([#4511]). `create_pipeline`
  accepts a task from a project reached through an alias ([#4534]).
- **A conversation kill also stops the older generation** that an account
  migration left running, for structured conversations whose older generation
  has recorded process custody ([#4546]).
- **The Telegram file confirmation page names the missing step** (no team, not
  the owner, no relay pairing, no linked Telegram, another linked account, or a
  session not signed in through Telegram) in English and Ukrainian instead of
  sending the owner round a sign-in loop. Each state explains the gap and offers
  Telegram linking or sign-in in place, or a button to the team or sign-in page;
  a missing relay pairing shows directions only ([#4484]).

### Maintainer notes
- **Secret input, slices 1 and 2.** The destination rules, the metadata-only
  request ledger and the atomic mode-0600 writer ([#4498]), then the owner
  routes and the masked entry card in Decisions ([#4508]). Nothing creates a
  request yet; agent tools and Telegram delivery are later slices.
- **Publication and deploy gates.** Publication retries keep green touched-test
  checkpoints under load ([#4380]). The candidate performance gate accepts the
  settlement of deliveries to dead recipients as retained evidence ([#4518]).
  The macOS newcomer rehearsal expects the Antigravity CLI as missing ([#4541]).
- **Designs and notes.** [#4501] designs opening a conversation by identity.
  [#4322] and [#4519] document how Codex project membership interacts with
  moved chats; they change no behaviour.

## [2.4.0] — 2026-11-26

The `v2.3.0` tag already contains seven of the pull requests listed below:
[#4258], [#4345], [#4348], [#4359], [#4364], [#4365] and [#4374]. They merged
after the 2.3.0 release cut and before its tag, so the 2.3.0 notes do not
list them and this section does.

### Added
- **Antigravity is a supported engine.** Agents can be launched on the
  Antigravity CLI (`agy`, which has to be installed) through a structured ACP
  host, with its own model catalog, and can fill roles in pipeline stages
  ([#4323]). A conversation on it is controlled through the same composer and
  conversation-host API as the other engines ([#4400]). Board cards, scanner
  discovery, the feed and transcript reader, the timeline and search understand
  its sessions ([#4403]). A "quota reached" answer becomes a five-hour limit
  window that shows in the limits footer and in the `account_limits` tool. The
  persisted quota record passes through two redaction steps before it is stored,
  covering email addresses, Google access tokens and API keys (`ya29.…`,
  `AIza…`), the word "Bearer" and home paths (`/home/…`, `/Users/…`,
  `C:\Users\…`). The ACP host first replaces an email, a `ya29.…` or `AIza…`
  token and "Bearer" followed by whitespace and a value, and cuts the error to
  500 characters. The quota parser then replaces any email, token pattern or home
  path still present and the bare word "Bearer", and caps the stored message.
  An explicit quota rejection received before the prompt was accepted also
  writes an `antigravity.delivery_failed` item whose reason carries only the
  host's first-pass message, without the second pass. A bearer value that does
  not directly follow "Bearer" and whitespace (after a colon, for instance), the
  tail of a value past its first character outside letters, digits, `.`, `_` and
  `-`, and other credential formats can survive in either place ([#4407]). The engine has
  its own periodic-table "Ne" mark with a glow while it works ([#4420]). In the
  agent mapping table the three engines fit one row as icon segments, and every
  engine that is not ready offers a sign-in or install card; for Antigravity,
  which has no login command, the card runs a real ACP probe that opens a
  session without calling a model ([#4473]). Stored metrics rows from before the
  Antigravity bucket existed still read ([#4404]).
- **Trusted relay requesters.** A relay target can hold entries bound to a
  project that select an elevated run for a requester the owner has approved;
  every other valid request keeps the restricted answer profile. Moving the
  target to another project suspends its entries, and moving it back restores
  them ([#4337]). The owner enrols a requester with a one-time code that expires
  after ten minutes, manages the list from the target's settings panel, and every
  change is audited. A new `relay_trusted_requesters` tool proposes changes that
  the owner approves in the browser through a single-use link ([#4384]). A verified
  non-owner requester can be answered through the guest runner with the same
  context, memory and history-photo handling as an owner's guest turn. This stays
  off until the paired service releases the matching capability ([#4363]).
- **Pipeline stages appear as tabs in the stages window.** The lane graph maps
  onto a tab strip: steps, return (fix) tabs, conditional stages marked "if
  needed" and detached stages, with a popover and the graph beside it, on desktop and on the phone, in English and Ukrainian ([#4311]).
- **Task chart rows open their conversation and show real working time.** A
  click on an attempt row, or Enter or Space on its label, opens the
  conversation the attempt recorded. Rows read "Worked" from the turns in the
  whole transcript and label the wall-clock span separately as "Calendar span";
  waits and settlement never count. The transcript is read through the new
  `GET /api/board/work-time`, which is cached and limited to the caller's
  workspace. It reads only Claude and Codex `.jsonl` transcripts and skips a
  transcript larger than 128 MiB, so rows of other engines and of such
  transcripts take the fallback. An unreadable transcript shows the labelled
  last-turn text, or, when the attempt has no observed turn, an unknown work
  time ([#4375]).
- **The Telegram bot sends Excel and Word documents** (`.xlsx`, `.xls`,
  `.docx`) under the existing safety checks ([#3585]). `telegram_bot_reactions`
  lists the reactions a chat allows and `telegram_bot_set_reaction` sets one on
  a message, under the seat grant and the chat allowlist ([#4429]).
- **The quota burndown chart opens for the Claude and Codex accounts listed
  in the limits footer.** Inactive lines in the footer get the same chart button
  as the active line. While an account handoff is in progress, a newly active
  account whose limits reading has not yet been matched to its identity shows no
  chart trigger until the match arrives. The chart has a weekly and a session tab: observed
  stretches are solid, and gaps, a late first sample, a stale last reading and an
  unobserved window are dashed, with a readout that says the share is estimated.
  When the plan reports no weekly or no session limit, the panel explains that
  there is none. A per-model weekly limit of a Claude plan has no tab of its own.
  `GET /api/limits/history` accepts `engine` (`claude` or `codex`) and
  `account`; an inactive account is served from stored history with no live
  provider read, and an inactive Codex account can also backfill from local
  transcripts.
  Copilot and Antigravity have no burndown chart. On the phone, the Accounts
  panel opens the chart from the row of a Claude or Codex account, including a
  non-active one, by pressing its window lines. A signed-out row that still
  keeps a quota window offers the same press. A row with no window has no press
  until it is expanded; an expanded row of a signed-in account then shows a
  "No data yet" button that opens the chart. A signed-out row with no window
  offers no chart press ([#4469]).
- **Disk pressure starts a cleanup pass.** On a disk warning or critical
  reading, or below `LLV_CLEANER_FREE_GB` (150 GB by default), the serving
  Viewer starts a guarded cleanup pass. A lease serializes passes across
  Viewer generations and a finished pass starts a 15-minute cooldown. Scratch of
  an open or parked lane, anything a process or container still references, Git
  data, keep markers and evidence inside its seven-day retention are protected.
  Self-update checkouts beyond the newest 15 go through the release owner's
  removal gate. Each removal is recorded with its path, size, class and proof,
  and the disk card and a seat wake report free space before and after ([#4401]).

### Changed
- **Telegram decision forms are sent without polls.** The message names the
  project, spells out each question in full with lettered options and a ✅ on the
  recommendation. A long form can shorten option labels and reduce previews. The
  board link, copy button and text replies remain, and earlier polls and receipts
  stay as they were ([#4434]).
- **Waiting keeps only what the operator has to do.** A hold parks a task only
  when its kind is operator or the operator wrote it. A shared classifier sends
  every other task to the operator, the seat or the agents, and the seat gets
  resumable waits as lines in its agenda. A board maintenance run is refused when
  it tries to park work on the operator ([#4270]). A hold that names a task, a
  pull request or a future date stays in effect while that prerequisite is open;
  a completed task, a closed or merged pull request and an elapsed date return
  the task to the seat ([#4431]).
- **Phone and desktop agree on states and hints.** A finished agent reads
  "done" on both, an idle hosted seat reads "waiting" quietly on the phone,
  priority hints show only on Inbox cards, the stage pane's controls stay on one
  line, and a Stages connector is drawn only where it fits inside the lane
  ([#4430]). The memory profile window puts levels on the left and rules on the
  right ([#4312]).
- **Relay requests reach the owning project's seat.** A request verified as
  coming from the owner is handed to the seat of the target's project, ready
  attachment descriptions go with it, and a guest handoff keeps its restricted
  grants, also after a pause ([#4315]). Relay answers keep their Markdown links
  and their public URLs with query strings when they reach Telegram ([#4468]).
- **`request_attention` from another project notifies.** The operator's view
  moves only when the request belongs to the project on screen; for any other
  project the existing notification appears and a click navigates ([#4441]).
- **Manual updates wait only for required checks.** A failing optional check,
  such as Windows, no longer blocks an update and is named in a warning. Failing
  required checks and an unreadable branch protection still block it, and the
  dialog names each failing check in English and Ukrainian instead of showing the
  runtime-host message ([#4465]).
- **A Codex stage refused as a cybersecurity risk is parked with that reason.**
  The saved attempt shows "Codex cybersecurity refusal", and once the host is
  idle it is retired. Changing the provider remains the seat's decision
  ([#4449], [#4470]). A Codex stage that fails with a transient workspace
  requirements error is resumed in the same conversation after one, two and four
  minutes, and each retry is recorded on the attempt ([#4391]).
- **Attempt scratch is cleaned when the attempt ends.** Terminal attempt events
  give each registered scratch root a deadline, routine passes remove expired
  roots in expiry order (up to 32 per pass), a malformed command line no longer
  stops a pass, and measurement and expiry queues drain even while retirement is
  backed off. The cleanup report shows bytes reclaimed in the last hour
  ([#4372], [#4418], [#4442], [#4471]).
- **macOS and Windows log expected limits as information.** The notes that CPU
  placement is off and that agents run without the Linux signal boundary are
  info there and stay warnings on Linux ([#4446]).

### Fixed
- **Closing a conversation takes it out of the address.** A reload no longer
  reopens a conversation the operator closed ([#4497]).
- **The board header's Timeline button joins its neighbours** as the last segment
  of the panel group instead of a separate box ([#4374]).
- **Seat messages and the seat tick.** The selector `here` always selects
  this installation, even when a linked machine is also labelled Here; such a
  peer is addressed by its full install ID. A linked machine is otherwise
  addressed by its label or an install-ID prefix whenever that name is
  unambiguous, or by its full install ID. Any other label that matches both
  this machine and a linked one, or several linked ones, is refused with
  `machine_ambiguous` and the candidate install IDs. Local delivery also takes
  "this machine", this machine's own label or its install ID when no linked
  machine answers to the same name ([#4178]).
  Seat task pages keep to the configured wake interval ([#4222]). A tick keeps
  its result when the journal is busy ([#4356]). A wake whose reply was pushed
  beyond the event-log tail by later events is recognized as answered ([#4395]).
- **Deliveries and hosts.** Held deliveries whose account switch keeps failing
  settle with an owner receipt, and a dispatch that may have started settles as
  unknown unless the destination confirms arrival ([#4432]). A worker's decision
  notice tells the launcher to answer it with `send_message` ([#4397]). A refused
  recipient-evidence check names its cause category, and the paid-credit guard
  retry log is bounded ([#4386]). Credit-guard reseat stops cycling on an unchanged
  dead generation and conversation stops are scoped ([#4171]). A stop that was
  confirmed stays counted in retirement totals, and a Codex host that is already
  retiring no longer requests a second custody ticket ([#4229], [#4458]). An idle
  Codex host whose rollout is too large to read within the acquisition budget is
  still retired ([#4381]). A busy launch writer ends in a safe retry ([#4455]).
  Viewer startup adopts hosts in checkpointed batches and no longer blocks deploy
  admission ([#4352]), and the startup host census skips terminal host records
  ([#4415]).
- **Pipelines.** The "Latest pipeline result" block of a pull request follows
  the final verdict after a failed re-check ([#4079]). A passed stage whose
  accepted commit is already published leaves committing and opens its pull
  request ([#4452]). Standalone mergers are recovered after a checkout handover
  ([#4258]).
- **Tools, reads and updates.** `list_pipelines` with `includeClosed` includes archived
  lanes ([#4433]). `list_tasks` and the curation panel answer within budget under
  load ([#4402]). An archived correction stays first for the curator until its own
  disposition ([#4436]). Linked-install GitHub reads name the cause when they fail
  ([#4364]). Checkout readiness answers from a revision-bound `GET /api/ready`
  instead of the full board read ([#4383]).
- **The Viewer does less work per update.** Fewer registry reads and snapshot
  copies on hot paths: the delivery owner lookup ([#4377]), project account
  bindings ([#4454]), snapshot refresh and fully hot collections ([#4467],
  [#4472]), processless archive entries during reconciliation ([#4482]),
  workspace reach checks and manager seat aliases ([#4440], [#4365]), and Codex
  quota probes, which share one CLI launch admission ([#4463]).

### Security
- **Next.js moves from 16.4.2 to 16.4.6.** 16.4.5 is the first 16.4 release patched for
  GHSA-f3mh-rxg3-f5g2, and 16.4.6 includes it; `eslint-config-next` moves with
  it ([#4345]).
- **Relay attachments stay inside the run's outbox.** Files are staged against
  the run's canonical path, links inside that boundary are refused, and a symlink
  to a sibling run is refused. Completion refusals are recorded, sanitized
  ([#4359]).

### Maintainer notes
- **Release flow.** The release preflight and the publication use one required
  merged-pull-request check, an untagged version on main is reported as
  `release-version-mismatch`, and a release pull request merged on GitHub through
  a batch counts as merge proof ([#4179], [#4447]).
- **Local gate and CPU admission.** Check planning is shared by stage, hook and
  batch ([#4422]). Slots that are free make progress again, a publication started
  from an older lane checkout is recognized, and the queue no longer fences itself
  on a hook's own child ([#4419], [#4437], [#4366]). Green touched-test
  checkpoints survive retries ([#4348]), stage dependency preparation runs on the
  pinned Bun ([#4423]), and the supervised command's signal is recorded when the
  recorder dies ([#4439]). Lane publication succeeds inside the Viewer container
  ([#4376]), and fixtures write only into their temporary roots ([#4412]).
- **Privacy gate.** It reads committed attributes with Git 2.39 and has a larger
  suite budget ([#4396]), and accepts the squash co-author trailers GitHub
  composes on landed main commits ([#4438]).
- **Diagnostics.** File-transaction blocking waits carry a subject, label, call
  site and holder ([#4378]), and keyed registry reads in pause reports carry the
  Viewer operation ([#4448]). The native caller artifacts watch is removed when
  the last artifact goes ([#4426]).
- **Designs.** [#4291], [#4293], [#4443], [#4445], [#4457] and [#4500] add design
  documents for owner facts, controller jobs, host retirement, the Update dialog,
  composer decoupling and disk cleanliness; they change no behaviour.
- **macOS newcomer check.** It records first-start retention and accepts the
  receipt contract of an already published package ([#4264], [#4399], [#4450]).
- **Test stability.** [#4316], [#4428] and [#4462] repair fixtures and
  assertions without changing product behaviour.
- **Linked-install recovery.** While a linked peer recovers, the check for
  sharing that changed during the sync compares against the sharing list stored
  locally instead of the empty digest the recovery sends, and the linked-install
  HTTP tests were restored ([#4388]).

## [2.3.0] — 2026-11-22

### Added
- **Codex CLI 0.170.0 is supported.** The app-server protocol schemas that
  0.170.0 generates are pinned, and the reviewed native window now covers
  0.168.0 through 0.170.0. A change to the agent message display in 0.170.0 had
  made the 0.169.0 fallback refuse it at admission, so Codex launches stopped
  when the CLI updated ([#4243]).
- **`list_tasks` and `list_pipelines` accept a project by name.** The project
  can be given as its key, display name or folder name, in any letter case. The
  selection is resolved once, with the caller's authority and the whole alias
  chain behind the spelling, and is checked again at every later step. If an
  alias is redirected or the caller's access is revoked while a page is being
  read, the call ends with a non-retryable refusal, no rows and no cursor
  ([#3795]).

### Changed
- **Voice Delegatus calls use GPT-Live 1.1.** New calls made through the API
  backend request `gpt-live-1.1`; the per-minute rates the provider lists are
  the same as before ([#4245]).
- **The board timeline is easier to read.** An attempt that is open but idle is
  drawn as the thin line with a start tick, and thick spans appear only while an
  agent is working. Overdue items use one ink, durations are floored to whole
  minutes with `<1 min` below that, and a live row whose start is unknown says
  so. The return control moved onto the time axis, which keeps a constant
  height, and the flag at the right edge stays inside its lane ([#4234]).
- **A stage's agent is retired earlier once the stage has a verdict.** The
  verdict waives the one-hour idle wait when the turn is closed and no
  delivery, attention request, continuation or live work still needs the agent.
  Publication custody still applies: while a publication, a publication
  admission or a remote action is pending, the matching agent is kept. The
  reason is recorded and the transcripts and stage records stay ([#4276]).
- **Pipelines start sooner when several lanes share a repository.** A new lane
  releases the shared Git turn as soon as its checkout is verified instead of
  waiting for another lane's dependency setup ([#4223]). An already linked
  worktree dependency set is admitted without waiting for the writer, and a
  reused set is trusted only while its recorded seal still matches.
  Missing or unreadable payload digest records are recreated under the writer
  after the graph validates, and a digest that is available and disproves a
  match still refuses the set. A graph whose receipt already records the
  portable digest survives a byte-identical restore even though inode numbers
  changed; a copy that has only the older inode-bound digest is still refused
  when that digest changes. A permission repair that times out is retried
  once with a fresh preparation budget ([#4196], [#4341], [#4342], [#4351]).
  In the authors' fixtures a warm link went from about eight seconds to under
  80 ms with 331 linked worktrees.
- **Resource statistics are collected inside the Viewer on macOS and Windows.**
  The separate collector worker cannot verify kernel containment there. Linux
  keeps the worker by default ([#4346]).
- **Managed releases keep bounded Docker storage.** The current and the
  rollback image are retained, unreadable checkout holds are reported, and the
  disk report accounts for allocated scratch space and Docker usage.
- **A checkout install whose services are already in their expected slice
  switches through the launcher's in-place relaunch.** Live agent hosts and
  helpers keep running instead of being stopped with the service's scopes. An
  install with a service outside its expected slice still switches by
  relocation, which stops and starts it, and the preflight names the mode.
  Claude hosts that talk over stdio still end when the Viewer is replaced
  ([#4260]). Evidence sampling during such a switch has a
  per-sample deadline, and a restart needs a fresh healthy serving witness
  ([#4193]).

### Fixed
- **Relay owner replies.** A relay conversation's reply is queued on that
  conversation and survives the retirement of its host, and the relay chats
  panel shows a diagnostic line when a continuation could not be delivered.
  The chat now names the cause, such as missing history, an unavailable
  account or project folder, or a conversation on another engine. A turn keeps
  the trigger, the ten preceding messages, the reply chain and short-term
  memory within its prompt budget: tool details are compacted first and cuts
  are counted. When the current owner instruction can stay inline, an oversized
  turn points to a file with the whole conversation; an instruction too large
  to stay inline is refused ([#4347]).
- **A refused clone move is explained.** When another install holds a clone and
  the relay answers 409 `answered_elsewhere` to a confirmed move, the target
  route now answers 409 as well. The settings keep the confirmation open and
  show release-first guidance instead of closing it while the row still
  promised the move ([#4233]).
- **Numbers survive in custom Telegram form replies.** A word of several
  letters after a numeric separator stays in the custom text instead of being
  read as a choice ([#4249]).
- **Typing and dictation stay responsive on large boards.** In browsers with
  AudioWorklet whose capture worklet initializes, dictation is captured there,
  so a long page stall no longer repeats part of the recording; other browsers
  and a failed worklet setup keep capturing on the main thread. The
  orchestrator seat is sent to the client in the portions its panel reads
  ([#4269]). In browsers with ResizeObserver, a board clock tick no longer
  re-reads the width of every pipeline card's stage strip; it measures when the
  fold or the width changes, and browsers without it still measure on each
  commit ([#4272]). The composer field sizes itself with the
  browser's intrinsic sizing where supported, which removed 184 forced geometry
  reads when typing 37 characters in Chromium ([#4277]). Scanner frames of
  several megabytes are split by searching each new chunk once ([#4294]).
- **The Viewer does less work per update.** Fewer registry and state reads
  and less copying on hot paths: path projections in the file scanner
  ([#4250]), the Update dialog's work inventory ([#4254]), transcript
  locations without credential discovery ([#4324]), delivery history for a
  targeted agent ([#4325]), one dismissal index per Decisions response
  ([#4318]), reconciliation checks, board invalidation and revoked-seat
  deliveries ([#4333], [#4334], [#4344]), curator and seat permission checks
  ([#4343]), MCP caller lookup ([#4199]), checkout health reads ([#4252],
  [#4332]), interruption lists, state-write statements and cache accounting
  ([#4301], [#4302], [#4304]), and the admission queue, sweep worker and rules
  view ([#4248]).
- **Delivery and registry.** Every delivery wait has a deadline and ends in a
  terminal state when its target dies or is replaced. A send to a Codex agent
  whose conversation has a pending account switch is held under a bounded
  deadline that verified work renews, and the immediate answer carries a plain
  explanation and the deadline while the switch is preserved. The wait code
  follows the switch phase: `switch-after-turn` while the switch waits for the
  running turn to end, `switching-accounts` while it is requested or
  preparing, and `switch-failed` after a recoverable failure. Injected context
  is refused instead of held across the switch.
  Queued instructions whose attempt was replaced keep a notice for the sender
  ([#4144]). The registry no longer opens a nested SQLite transaction, so seat
  alarms survive a transient store error ([#4156]). The first read after the
  database is replaced sees the new database ([#4180]). Spawn attempt identity
  is exact on SQLite 3.39 ([#4219]). A delivery reservation is refused after
  the writer deadline instead of landing late ([#4255]). The Linux sweep stops
  Claude and Codex processes that Delegatus launched but that have no live
  registry entry, after checking launch, identity and custody, and settles the
  operations of a retired seat ([#4256]). MCP lessons and bridge reports retry
  under the same key after a proven pre-write refusal ([#4201]).
- **Pipelines and checks.** A stop that is still settling no longer blocks
  another ready pipeline from starting ([#4211]). An urgent stage wakes as soon
  as its CPU measurement ends ([#4210]). A heavy check waits at most ten
  minutes for CPU pressure to ease before the usual queue order applies
  ([#4174]). A recorded check keeps its verdict under Codex shell policies and
  when two waits share a turn, and a log path that is a dangling symlink is
  refused before a ticket is created ([#4200], [#4022], [#4350]). Publication
  checks refuse when the Cloud catalogue answers 404 ([#4221]). The Mac
  launcher's first-run check is described accurately ([#4298]).

### Security
- **The relay checks who is asking before it offers tools.** A requester that
  was not the author of the trigger message, a request that claimed to be both
  owner and anonymous admin, an owner delivery without an owner and a guest
  claim not made by the owner are now declined as invalid. Before this, a forged
  owner flag on a member's message exposed the owner's tools and the owner
  session ([#4328]).
- **Seat tool permissions follow the current seat.** When a prototype form is
  read, scoped or published without a task, a caller that is not the project's
  designated seat, including a superseded or revoked seat, is refused with
  `workspace_forbidden`. A pipeline agent bound to one task keeps the task
  path. A stored receipt is checked against the caller's scope again before it
  is replayed ([#4158]).

### Maintainer notes
- **Privacy checks.** The trusted publication scan still runs on every pull
  request, and the self-tests run when the privacy tools, catalogs, workflows
  or their dependencies change, with a nightly run of the complete suite
  ([#4236], [#4237]). Media metadata is inspected without OCR or FFmpeg, and a
  main push is checked with the GitHub-signed committer of a squash merge
  ([#4240]). The behaviour is documented in [#4238].
- **Local gate.** Exact verification results and green test checkpoints are
  reused, expensive tests are scoped to what changed, and gate harness suites
  use fewer workers ([#4251], [#4265]). Ordinary pre-push service parents get
  first-in-first-out admission again ([#4214]).
- **Cleaner.** A run controller with disk-pressure and daily triggers is
  present, but startup supplies no launcher yet, so nothing starts it
  automatically ([#4262]).
- **Diagnostics.** The stall profiler names the callers behind instrumentation
  wrappers ([#4182]). Performance request drops are counted as expired or
  overflow ([#4216]), serving workload is counted by route, tool and process
  age ([#4326]), and urgent-stage CPU capacity probes record bounded evidence
  ([#4305]). Seat ticks keep settled report keys out of new debt and skip the
  release check where releases are off ([#4247], [#4183]).
- **Builds and images.** The Docker image check includes the check worker
  client ([#4218]), and the macOS DMG build bounds its Swift fixture waits
  ([#4226]).
- **Cleanup.** Dead scanner code is removed ([#4297]). Attempt cleanup resumes
  and removes eligible roots within each bounded pass.
- **Batch landing proof.** In cold issue delivery and for a recovered carrier,
  a batch carrier counts as landed only when the reviewed patch is present
  both at the carrier's landing and at the current default-branch tip,
  including for work merged with a merge commit ([#4257]).
- **Stage evidence retention.** When a stage's evidence is preserved, a media
  file whose exact bytes the lane repository's verified object store already
  holds as a Git blob is matched by content, so a renamed copy matches too, and
  is skipped instead of being copied. Files under `.artifacts` and media named
  in the report are always copied, and when the repository or the lookup
  cannot be verified every selected file is copied. The selection is reported
  alongside the pressure outcomes ([#4259]).
- **Test stability.** [#3934], [#4217], [#4227], [#4235], [#4299], [#4308],
  [#4309] and several relay fixtures repair or tighten fixtures and assertions
  without changing product behaviour.

## [2.2.0] — 2026-11-18

### Added
- **The relay can read a public web page.** A new local `read_page` tool
  works with Claude, Codex and Codex Cloud conversations, except for guest
  requests and for runs that carry the owner's tools. It accepts only
  `http`/`https` addresses without credentials, checks every redirect (at most
  five) and every DNS answer, and refuses localhost, this machine's own names
  and addresses, and private, link-local and reserved ranges. A page is capped
  at 2 MiB and its text at 16 KiB, and no cookies are sent. Restricted Codex
  and Codex Cloud runs now search through cached web results instead of live
  ones. When such a run opens a page that cannot be checked, the answer of that
  round is discarded. A fresh tool-loop request with a round left then gets
  another round told to use `read_page`; a persistent conversation or a final
  round fails the request instead ([#4085]).
- **The relay sees earlier photos and accepts more image seeds.** When the
  service offers it, a conversation's history photos (JPEG or PNG) reach the
  model and can be fetched, within ten attachments in total and 20 MiB per file;
  an invalid historical item is dropped on its own. A member's avatar returned
  by a read tool can be passed as an image seed, up to ten seeds ([#4071],
  [#4040]).
- **A stage card opens its cloud task.** When a stage's latest attempt ran in
  the cloud, has a valid task link and has no conversation to open, its card
  shows a link to that task in place of the conversation button, on the board
  and on the phone, in English and Ukrainian ([#4083]).
- **An interrupted Claude Cloud submission can be recovered.** Delegatus saves
  a nonce for each submission and, on restart, looks for the matching session
  within 20 seconds. When it cannot tell whether the submission happened, the
  lane waits for a decision. `resolve-decision` from its creator, the project's
  seat or the operator records, with a reason, that a possible duplicate run is
  accepted and clears the wait. It does not continue the lane: a separate
  `retry-stage` starts the next attempt, or `override-stage runtime=local`
  followed by `retry-stage` runs the stage locally. The old attempt's result is
  never accepted ([#4013]).
- **A form answered another way can be acknowledged.** `dismiss_attention`
  accepts `acknowledge: { evidence }` for a prototype-review answer whose
  delivery settled without success and whose answer was carried out another
  way. Only the project's seat or the operator may acknowledge. The task can
  then close and the wake signal stops; the original answer is kept and nothing
  is resent. An undecided round, a delivery that already succeeded and one
  still pending are refused ([#4023]).
- **The cleaner role gains a disk mode and a guarded launch.** The cleaner now
  offers a `disk` mode beside `checkout` and runs on Codex GPT-6.1 Sol at high
  effort. A disk-mode cleaner asks for a restricted, read-only sandbox with no
  subagents and no approval escape. On a machine that cannot provide that
  sandbox, the launch continues without one, and Delegatus records the mode the
  agent actually got. Nothing starts this agent on disk pressure or once a day
  yet, and it has no tool that removes data. Both are still design work in
  `docs/design/cleaner-agent.md` ([#3950]).
- **Mac launcher reattaches to its own Delegatus.** When the app was closed and
  its Delegatus kept running, the launcher recognises it and offers an
  **Open existing** button ([#4048]).
- **Codex 0.168.0 and 0.169.0 are supported, and GPT-6.2 Sol and Astra can
  be chosen.** Codex 0.169.0 changed two protocol shapes and was refused at
  admission, so Codex launches stopped once the CLI updated. Both versions now
  ship with their reviewed protocols ([#4065]). GPT-6.2 Sol and GPT-6.2 Astra
  appear among the Codex model choices, with their effort levels and cost
  hints ([#4149]).
- **The relay answers more kinds of requests.** It answers a clone owner's
  guest-mode calls with one final text reply or a hand-off ([#4064]). It shows
  images that an owner tool returns and can reuse them as references in image
  tools and replies ([#4051]). It accepts generic or truncated action
  summaries, rereads an unknown action receipt within a bounded budget, and
  says plainly when a confirmation's final outcome is unavailable ([#4062]).
- **Relay settings show where each clone is answered.** Pairing never takes a
  clone that another install answers: such a clone stays switched off here, the
  settings name the install that answers it in English and Ukrainian, and
  moving it asks for confirmation first ([#4150]).
- **Codex Cloud environments install the repository's pinned toolchain.** An
  automatically created environment reads the exact Bun, Node and package
  manager versions from the bound repository, installs them, checks the
  versions and runs frozen dependency installs. Missing or conflicting pins
  keep a stated readiness reason ([#4110]).

### Changed
- **The merge queue blocks only on required checks.** An optional failing
  check is recorded on the lane and shown to the seat as a note instead of
  stopping the merge. When the set of required checks is unknown, every red
  check still stops it, with a stated reason ([#4117]).
- **The task chart suits a project manager.** Working tasks come first, tasks
  that wait on you sit in their own group, tasks idle for more than three days
  fold into a closed line, and tasks are ordered by due date ([#3995]).
- **The seat tick lists waiting and overdue tasks by id** and keeps decision
  forms current ([#3949]). The seat's closed tick switch shows its state in the
  first frame of the card ([#4089]). The seat mandate and the board maintainer's
  brief now say the same thing about who changes the board ([#4045]).
- **Cloud attempts have a short record.** A settled Cloud attempt shows its
  summary, result, engine, model, effort, account and task link in stage,
  compact and list reads ([#4084]).
- **Lane actions repeat only new brief warnings.** An action returns the
  warnings caused by the text it changed instead of every standing one
  ([#4024]).
- **A local Claude stage launch records how its account was chosen:** the
  selection time and reason, and the session, weekly and model usage readings
  with the times they were taken. A reading can be missing when none was
  available ([#4059]).
- **The phone conversation header** shows the full model and effort line as a
  tooltip when the line is cut with an ellipsis ([#4057]).
- **Relay polling is easier to diagnose.** Status shows counters, the last
  outcome and its time. Failed claim, heartbeat and completion calls keep their
  HTTP status and a safe reason such as `lease_lost`. Records hold no hosts,
  credentials, chat ids or message text ([#4105]).
- **Structured-host stops explain themselves.** An orphan stop records who
  decided it and the ownership evidence behind it, without message text or
  paths ([#4099]).
- **Cloud checks reuse the environment's installed dependencies** and report a
  session timeout as a timeout instead of a generic failure ([#4116]).
- **GitHub text uses the publication language.** Generated pull request
  titles and bodies, issue comments, batch merge text and automatic revert
  pull requests are written in English whatever the board language. An
  explicit title and any description a refresh retains keep their text; a
  script-based hint tells the seat when a title or body line looks foreign and
  never refuses publication. Board titles, chat and task summaries keep your
  language ([#4118]).
- **Stage checks share a configured limit on test and typecheck workers**,
  so they do not run more of them than the machine can carry. On Linux,
  workers started through package scripts and nested compiler entry points
  count against that limit too ([#3978]). Free check slots are filled at once
  in arrival order, and a healthy nested check is suspended only when every
  slot is taken ([#4164]).
- **A closed lane's released stage scratch is removed after seven days.** The
  deadline is recorded when the scratch is released, and a rotating scheduled
  pass covers lanes that closed after release. Under disk pressure removal
  comes earlier, and data that is held or protected as evidence is kept
  ([#4093]).
- **Large installs do less work.** A runtime snapshot rebuild reuses cached
  session data that has not changed instead of reading it again ([#4075]). A released host's event window refills by
  streaming the journal: in the maintainers' benchmark on a 163 MB journal,
  peak memory fell from about 820–840 MiB to about 160–170 MiB and the longest
  event-loop stall from 560–780 ms to 4–6 ms, with identical retained events
  ([#4165]). A registry read copies fewer newly parsed rows ([#4161]). The
  seat tick narrows its failed-delivery lookup and shares one project alias
  snapshot ([#4170]). The release output fingerprint that an update proves is
  computed in a separate worker process, so a large output no longer holds
  the server loop ([#4168]).
- **The seat can route bounded operational work directly.** The default
  mandate keeps the assigned owner or uses the seat or one visible agent for
  authorized operations that need no repository edits or staged checks.
  When speed is requested, it calls for a faster tier the model and account
  support. Repository edits still go through an isolated pipeline and its
  required checks ([#4188]).

### Fixed
- **Candidate health checks can read the serving Viewer's SQLite registry.**
  The admitted MCP probe opens the existing registry read-only before
  promotion. The Viewer retains ownership of registry imports and migrations
  ([#4181]).
- **New pipelines can start while another lane's stop check is stalled.** The
  controller lets other lanes proceed when a stop lookup outlasts its inline
  budget. Runtime stop-evidence lookups read only the pages for the
  conversation being checked ([#4185], [#4189]).
- **A replacement attempt after a pause honors accepted stage overrides.** It
  runs on the engine and account the stage was changed to, instead of the
  previous attempt's ([#4087]).
- **Idle structured hosts retire again.** Every sweep had refused with "scope
  retirement target changed", so idle hosts, including those left by restarts,
  piled up. A host that is already gone is recorded as gone, not as a failed
  cleanup ([#4082], [#4098]).
- **A stage start stops the settled earlier agents of its lane itself.** It
  stops their recorded processes and confirms they are gone before the new
  stage starts, and it waits while an earlier agent still has an active turn or
  queued work. When processes remain after the stop attempts (up to three per
  agent) are used up, the lane parks and lists the survivors, which may need a
  manual stop ([#4030]).
- **Recovery details from the test repair.** The MCP server's restart timer
  re-arms when it wakes before its deadline, so the child recovers without
  another client request. Abandoned-lease diagnostics go to stderr instead of
  stdout. On Linux, a resource worker that runs in a private PID
  namespace is sent its request only after Delegatus has verified that
  namespace's kernel identity ([#4027]).
- **The worktree sweep finishes its pass and removes worktrees.** On a 495-worktree
  fixture the pass completes in about two seconds, with 66 discovery calls
  instead of 10,560 ([#4091]). When stage temporary data is over its cap or the disk
  runs low, each pass reclaims released scratch ahead of its seven-day expiry
  and keeps held and evidence-protected data ([#4055]), one deadline bounds each cleanup tick ([#4033]), and trash
  whose ledger row is gone is bound back to its owner before removal is decided
  ([#4034]).
- **Silent turns end and unanswered seat wakes recover.** A wake that gets no
  model answer is tracked and, after a nudge fails, the seat is rotated
  automatically ([#4029]). A finished spawned agent is no longer woken by the
  delivery status of its own end-of-turn notice ([#4044]). The seat tick reads
  open pull requests of finished lanes even when the forge answers slowly
  ([#4042]).
- **Publication is steadier.** A lane whose publication check is still running
  is not parked as "no progress" after 100 seconds ([#4043]), and a stale pull
  request publication recovers from exact Git evidence ([#4026]).
- **An agent launch outside a lane survives a brief write lock** on its setup
  records with a bounded retry under the same launch ([#4060]).
- **A skipped prototype critic no longer leaves the publish stage refusing.**
  Only a verified operator can skip it, and the review title says so ([#4037]).
- **A hidden lane is hidden the same way in the UI and through MCP.** Lane
  lists carry `dismissedAt` and `hiddenFromBoard`, and a new park resurfaces its
  decision ([#3987]).
- **Relay answers.** A long answer is no longer lost when the rich reply falls
  back to plain text; the full text stays in the saved record ([#4094]).
- **Task times survive SQLite 3.39 on macOS 13.** Millisecond fractions are
  kept for task ordering, the legacy watermark and deployment selection
  ([#4090]).
- **Self-update retention reports no error on a clean first start**, and its
  summaries name the failures they report ([#4038]).
- **Mac launcher first run.** A first run that meets `HEAD 404` on its port
  reuses a verified older Delegatus or explains the problem in English and
  Ukrainian ([#4016]).
- **Orphaned and finished hosts retire.** A host whose server process is gone
  is reported as orphaned instead of deliverable and is recovered
  ([#4123]). Hosts left behind by a restart or an abandoned turn retire after
  checks that the owner is dead and the work is idle ([#4095]). Claude turn
  completion is recognised across native attachments ([#4096]). An oversized
  Codex transcript turn is decided from its tail ([#4130]). A host whose dead
  owner left its event cursor behind can retire ([#4127]), and a replacement
  claim is recorded as changed instead of a failed cleanup ([#4132]).
- **A stage whose host died settles within a bound and can be retried**
  ([#4067]). A message to a stage attempt that already passed, failed, was
  skipped or waits for a decision, and whose delivery would have to restart that
  attempt's guarded host, is refused at once with a 409. The reply names
  `retry-stage`, `resolve-decision` for an attempt awaiting a decision, and a
  live successor where one exists, instead of waiting ten minutes. What happens
  to the send depends on proof of dispatch: when the delivery queue can prove
  the send never went out, it is recorded as failed and is safe to resend; a
  held send that the runtime journal already admitted, and so may have reached
  an earlier host, stays delivery-uncertain ([#4122]).
- **Seats and deliveries recover on their own.** A designated seat whose host a
  release handover cut off starts again without waiting for a message
  ([#4124]). An adopted Claude host no longer counts its previous writer's
  inputs against its own input window, so an idle host accepts delivery again,
  and a seat starts recovery after two proven failed deliveries ([#4049]). A
  confirmed Claude send no longer coexists with a refused follow-up ([#4032]).
  Controller passes keep their deadline under host load, and a failed
  delivery-progress write never loses a delivery ([#4139]).
- **A started check keeps its verdict.** `wait_for_check` reads the log named
  by the run record ([#4104]), and when the Codex process waiting on a check survives a
  release handover, the new Delegatus recovers that wait and returns its
  verdict, or an explicit unknown at the original deadline ([#4120]).
- **A one-time publication repair cleans up after itself.** Proven repair
  output ends in a commit or is removed automatically. When another owner holds
  custody of the checkout, the repair refuses explicitly with a decision
  request and leaves the checkout as it found it ([#4039]).
- **Relay requests fail less often.** A busy delivery-record lock at launch and
  a lost continuation no longer end in a generic failure ([#4100]). When an
  attached or replied-to picture cannot be read, the text is still answered
  and a media-only request gets a plain explanation ([#4129]).
- **Packaging and updates.** The packed package's MCP entry resolves every
  module it imports ([#4148]). Re-deploying a revision after its rollback
  reuses or rebuilds its own release directory when Delegatus can verify that
  the directory belongs to the checkout and that its dependency and build
  outputs came from its own deploy commands; local changes or files it cannot
  prove generated are refused ([#4146]). A checkout deploy
  recognises the wait-owner helpers of live agent hosts instead of refusing
  over them ([#4169]). The launcher reaps child processes it inherits when it
  relaunches itself ([#4132]).
- **The loop profiler keeps a collected profile** when saving its settlement
  fails, and reports a fixed failure phase and code ([#4162]).

### Security
- **Hidden project files are not served.** File previews refuse files below
  hidden folders and symlinks that resolve into them, except the `.artifacts`,
  `.worktrees` and `.claude/worktrees` folders. Retained pictures copied by an
  older version are refused unless their source was admitted ([#4035]).
- **Guest relay requests run in a fresh short session** with no host or service
  tools, so third-party private context never lands in an owner's session and
  malformed Cloud output does not reach general logs ([#4070]).
- **Page reads keep to public addresses** (see `read_page` above) ([#4085]).
- **Tool home folders under your home directory are not served.** The artifact
  route refuses private tool homes and application configuration and state,
  while stage scratch and retained evidence stay readable ([#4103]).
- **Seat sign-in failures stay off the project report chat.** Notices go to the
  board and the verified private operator chat, and old report-chat retries are
  discarded. The Claude provider launchers now start with Bun's
  automatic `.env` loading disabled, so a project's `.env` files are not loaded
  into them. A variable that is already exported in the environment is not
  covered ([#4157]).

### Maintainer notes
- **Hosted privacy checks start again.** The privacy workflows moved from
  `pull_request_target` to `pull_request` after a GitHub brownout caused
  startup failures, and the Dependabot lockfile workflow follows them
  ([#4109]). The privacy gate judges a merge of the base branch by what the
  merge itself adds ([#4056]).
- **Checks and tooling.** Publish and macOS workflows read fresh npm data
  through `scripts/release-verify.ts` ([#4041]). Cloud checks accept the real
  shell wrapper and report a missing Bun as an environment failure ([#4108],
  [#4086]). The batch gate classifies a late failure that later passes as
  intermittent ([#4077]).
- **Batch gate and land results come through one native wait.** A Codex
  merger can use one `wait_for_check` call to retrieve the exit status and
  report for `gate` or `land`. If the recorder is lost before it records a
  final result, the wait returns an explicit unknown ([#4177]).
- **Test stability.** [#4107], [#4102], [#4078], [#4076] and [#4058] remove
  races and gaps in the succession fixture, the Windows launcher bootstrap, the
  resources cleanup test, the minimum-SQLite fixture and the OpenClaw resource
  observation test.
- **Benchmark protocol.** A bounded pilot protocol for cumulative autonomy and
  task routing is documented under `docs/design` ([#3706]).
- **More documented designs.** A full hands-free mode for voice Delegatus on
  Codex Cloud ([#4119]).
- **Merge and test tooling.** The batch gate names the member that adds a
  failing test instead of refusing the whole batch ([#4069]). Main's own
  failing tests were classified and the deterministic ones repaired
  ([#4027]; its runtime fixes are under Fixed), and [#4061], [#4097] and [#4145] make a Claude broker test, a retirement
  reader test and the README geometry controls deterministic.
- **Release preparation.** The release changelog, version and README pictures
  were first prepared in [#4133] and the release branch was joined to main in
  [#4147].

## [2.1.0] — 2026-11-14

### Removed
These deprecated surfaces were removed. Before upgrading from 2.0.0, check
whether you use any of them; each item says what to use instead.

- **The tmux transport is removed.** Every agent runs on a structured host,
  and Delegatus starts no `tmux` process. `LLV_SPAWN_TRANSPORT=tmux` is
  refused at the first spawn. The rollback switches
  (`LLV_STRUCTURED_HOSTS=0`, `LLV_RUNTIME_EVENTS=0`,
  `NEXT_PUBLIC_RUNTIME_UI=0`) now refuse a spawn and name the switch; unset
  them. A launch an older release left in flight on the terminal transport
  ends failed with a reason; launch it again. Stored rows that name a pane
  load as unhosted ([#3832]).
- **The external tmux endpoint mode is removed:** `LLV_LEGACY_TMUX_EXTERNAL`
  (and `DELEGATUS_LEGACY_TMUX_EXTERNAL`), `LLV_TMUX_TMPDIR` and the
  `legacy-tmux-migration-complete` marker. Compose no longer sets
  `TMUX_TMPDIR` or mounts `/tmp/tmux-<uid>`, and the Docker image has no
  `tmux` wrapper; drop them from your own Compose overrides ([#3407],
  [#3832]).
- **Sending to a conversation with no host is refused.** A message to a
  conversation that has no structured host and cannot be resumed answers 409
  with the code `no_delivery_host` and a reason. Held delivery and the
  account-migration drain work as before ([#3832]).
- **Answering by keys is removed.** `POST /api/answer`, the `dialog-key`
  action of `POST /api/conversation-host` (and of its older path
  `POST /api/tmux`) and of the MCP `conversation_action` tool, and the
  question card that keyed an answer into a terminal are gone. The remaining
  actions are `interrupt`, `kill`, `resume`, `compact`, `permission`, `answer`
  and `speed`; answer a question or a plan through the host that asked it,
  with `answer` and `permission` ([#3832]).
- **`POST /api/tasks/[id]/spawn` is removed.** Start an agent for a task
  through `/api/spawn` with the task id ([#3832]).
- **`GET /api/conversation-host` and `GET /api/tmux` are removed.** Both
  paths now export only `POST`, so a `GET` answers 405. The two modes of the
  2.0.0 `GET` are gone: the lookup that answered `{ target }` for `?pid=` or
  `?path=`, and `?attach=1`, which composed a `tmux attach-session` command.
  To resume a conversation in your own terminal, call
  `GET /api/attach-command?path=…` (it exists in 2.0.0 too) or use the
  attach dialog in the Viewer ([#3832]).
- **`POST /api/conversation-host/targets` and its older path
  `POST /api/tmux/targets` are removed.** Open views no longer poll them
  ([#3828]).
- **The terminal actions of `POST /api/conversation-host` and `POST
  /api/tmux` are removed:** `attach-terminal`, which opened a tmux window
  tailing a conversation's transcript, and `kill-target`, which closed a pane
  named by the resource list. There is no pane to open or close; read a
  conversation in the Viewer, and stop an agent with the `kill` action. A
  `reconfigure` or a send that no structured host can take answers 409
  ([#3832]).
- **Fields and values removed from answers.** Read the replacement value
  before you compare against the old one ([#3832]):
  `siblings` in the agent snapshot, the tmux entry of `systemHealth`,
  `rootControlHost` on transcript entries in `/api/files`, and
  `pendingQuestion.paneTarget` on those entries; the spawn receipt's
  `transport` is `"structured"` or absent and is never `"tmux"`;
  `controlHost.transport` on transcript entries and `transport` in a
  conversation's deliverability are `"structured"` (deliverability also
  `null`) and never `"legacy"`; the runtime `hostKind` is
  `codex-app-server`, `claude-broker`, `copilot-acp` or `unhosted` and never
  `tmux-legacy`.
- **The flow archive can no longer be read through the flow surfaces.**
  `GET /api/flows` and `GET /api/workflows`, which in 2.0.0 returned the
  archived flows, now answer 410 with the code `FLOW_RETIRED`, as every other
  flow and workflow route already did. The MCP tools `list_flows`,
  `get_flow` and `flow_action` are gone from the tool list of an ordinary MCP
  server: `tools/list` does not name them, and a client that still calls one
  gets the protocol error `Tool … not found` rather than a `FLOW_RETIRED`
  answer. Only an update probe by the runtime host sees them, registered on a
  health-probe server so that an installed updater from before the catalog
  probe still finds the names it expects; there they always refuse with
  `FLOW_RETIRED` and name the replacements. A call that reaches the internal
  tool service by a retired name gets the same `FLOW_RETIRED` refusal with
  `retryable: false`. Stored review rounds stay readable through
  `/api/review-history`; start work with `create_pipeline`, read it with
  `list_pipelines` and `get_pipeline`, and steer it with `pipeline_action`:
  a review runs as a reviewer stage with a fail edge to a fix stage
  ([#3879]).
- **Four MCP tools answer refusals with their own code and
  `retryable: false`.** A caller that repeated a call because it read
  `tool_failed` with `retryable: true` now has to change the call:
  `leave_lesson` answers an invalid lesson with its own code (such as
  `LESSON_INVALID`); `stage_report` gives each terminal refusal its own code,
  and `STAGE_REPORT_INVALID` and `STAGE_REPORT_CONTRADICTORY` are no longer
  retryable; `pipeline_action` answers a 400 refusal or `STAGE_CHANGED` with
  its own code; `message_receipt` answers `OPERATION_UNKNOWN` as not
  retryable. Tool descriptions and schemas now state each field's length
  bound and its unit, and oversized task, report and hold fields are refused
  with their field, maximum and actual length ([#3790]).

### Added
- **Linux desktop package.** An architecture-independent `.deb` adds Delegatus
  to the applications menu on Ubuntu and Debian. Its own window installs a
  verified per-user runtime, reuses a running Delegatus, explains busy ports,
  and offers login, stop, update and log controls in English and Ukrainian.
  Removal keeps user data. The initial package is unsigned ([#4015]).
- **Native Mac app.** A universal `Delegatus.app` in a release disk image opens
  its own window, installs its private runtime after confirmation, reuses a
  running server, and offers login, stop, update and log controls in English
  and Ukrainian. The initial app is ad-hoc signed ([#3925]).
- **Start at login.** Opt-in `delegatus service install` and `service remove`
  create and remove a per-user service on Linux and macOS. Doctor reports its
  status, and the install prompt offers the command ([#3849]).
- **One Settings window.** The header menu's Settings row opens one window,
  a dialog with a section list on the desktop and a full-height sheet on the
  phone, for privacy, Telegram, voice, memory, keys and workers ([#3796]).
- **A progress estimate on every task card.** An agent can set how far a
  task is with a whole number from 0 to 100 (`create_task` and
  `update_task` take `progress`, and `null` clears it). The card shows a
  short bar between its status dot and its words, on the desktop board
  and on the phone. The dot's popover says who reported the estimate and
  how long ago, and a report older than a day is drawn striped ([#3345],
  [#3395]).
- **A task summary and stage result lines.** A finished stage can leave a
  one-line result and a task summary; the task shows the summary in a panel
  and each stage's result in its timeline ([#3399]).
- **A timeline (Gantt) view of the board.** Tasks in progress and their
  stages are drawn over time, on the desktop and the phone. Bars show
  observed agent work separately from the time a stage stood open, and the
  chart follows a finger, a trackpad, the wheel and the keys without jumps
  ([#3545], [#3627], [#3992]).
- **Start a pipeline from a pull request, an issue or a conversation.** Paste
  a PR or issue link: Delegatus resolves the repository, base and head, finds
  the linked task and prepares a draft pipeline. From a conversation, the
  task card's menu creates an editable draft on the card. A conversation in
  a plain folder can become a draft that creates a local repository, and in
  a repository with no Git remote the lane starts from the checked-out
  branch ([#3263], [#3427], [#3836]).
- **A project setup recipe.** One opt-in setup command runs before a
  project's first builder, pinned to reviewed content, with its result shown
  ([#3265]).
- **Create a project by name alone.** The folder is created and bound for
  you, with no path to type ([#3566]).
- **A context menu on the project rail** to rename, move, crown, archive and
  delete a project, with an explanation for each item ([#3493]).
- **A Files view in the task album:** the files each lane committed, with a
  bounded preview that renders Markdown, loaded on demand ([#3716]).
- **Pipeline stages can run in the cloud.** Build and fix stages run in Codex
  Cloud when a project's stage runtime is set to it, with a per-stage
  override from the MCP `override-stage` action. A project's default stage
  runtime (local or Codex Cloud) is readable and settable through MCP and the
  project settings. Codex Cloud environments are found, created and bound per
  project and account by themselves. A Claude stage can run as a Claude Code
  cloud session on the account's subscription, and Delegatus prepares the
  scheduled task for each allowed account itself. A Claude Cloud stage that
  cannot run falls back to the local machine once and records the cause; a
  Codex Cloud stage does not (see Changed) ([#3398], [#3440], [#3471],
  [#3551], [#3552], [#3577], [#3742], [#3936], [#3952], [#3966], [#3984]).
- **A merged lane closes the GitHub issue it delivers.** Delegatus settles
  each delivered issue after the lane's pull request lands, whoever merged
  it, and no longer depends on the agent writing `Closes #N`. The issues come
  from the lane's links, the issue named on the first line of its title,
  the links of a lane it continues and the links stored on its tasks. A link
  marked as a part leaves the issue open with a short note of what landed,
  and an issue closed too early is reopened. A batch landing closes the
  issues of every pull request it carries. A project without GitHub keeps
  publishing, merging and completing on Git alone ([#3981]).
- **Connect the GitHub App to another repository** with one request and one
  confirmation from you ([#3572]). Agent pushes that change
  `.github/workflows` succeed when the installation grants workflow write
  ([#3408]).
- **Ultra speed for the orchestrator.** The orchestrator's runtime picker
  offers Ultra (the Ultrafast tier) on the desktop and the phone, and the
  choice is forwarded to the running Codex conversation. When the account
  does not offer Ultrafast for the model, the refusal names the account and
  the model ([#3419]).
- **Accounts.** The account row carries its limits, and the paid credit
  balance shows a whole number. Each Codex account has a «spend credits»
  switch, off by default, that lets it keep taking turns from its paid
  balance. Using a limit reset asks for confirmation first. A project's
  fallback account is used only when every other allowed account is out of
  capacity, and the flag travels with exported and imported bindings
  ([#3381], [#3612], [#3654], [#3682], [#3979]).
- **One saved OpenAI key serves the features you choose:** asks,
  conversational memory, learned rules, dictation, read aloud and Voice
  Delegatus each have their own provider choice ([#3508]).
- **Voice.** Several independent timers and reminders can be set by voice
  and are delivered when they fire. Voice Delegatus knows the current local
  time and the time of every turn. A voice call that drops reconnects by
  itself and goes on from the point where it stopped, and pending work
  finishes once ([#3564], [#3568], [#3636], [#3859], [#3896]).
- **Telegram and the relay.** A seat can fetch the photos, documents and
  video of a group message, including files over 20 and 50 MB. Files and
  every send method go through a paired clone bot, and a file send says
  plainly when the clone cannot send files. A report destination can be a
  topic in a chat the paired bot posts in. The relay accepts up to ten media
  per message, answers replies to long messages and long threads, shows the
  model images returned by read tools, and relay agents read pages, refine
  their searches and say what they searched ([#3532], [#3602], [#3632],
  [#3653], [#3661], [#3793], [#3877], [#3986], [#4007]).
- **`delegatus stop --all` stops every agent process Delegatus started.**
  It also stops each recorded launcher and every agent process in the
  registry, matched by its recorded process identity so a same-named foreign
  process is left alone, and reports what stopped. The header menu has a
  «Stop Delegatus» entry that asks first; on a team install it is for the
  owner. It works on Linux and macOS ([#3252]).
- **An administrator setting turns off the built-in Update button**
  ([#3927]).
- **Install as an app.** Delegatus has a web app manifest, and the guide has
  a section for authors of community launchers ([#3839]).
- **A guided first run.** The setup guide is rebuilt on the real components
  and leads to the orchestrator's first form. A newcomer whose install
  inherited older state is told so when the guide first opens ([#3867],
  [#4005], [#3838]).
- **Workspaces.** MCP tools respect workspace boundaries, each workspace has
  its own defaults, a member picks from the accounts their workspace allows,
  and a project's seat can place Delegatus's own browser-check member into
  its workspace ([#3415], [#3546], [#3880]).
- **Stale decision forms can be withdrawn,** and an answer that could not be
  delivered no longer waits in Decisions forever ([#3928]).
- **Model support.** The Codex integration speaks the protocols of Codex
  0.164.0 through 0.167.0, including the newer approval callbacks, and a
  newer minor CLI no longer stops launches. Claude Fable 5.2 is registered
  and named correctly. Model pickers offer the current models (GPT-6-Astra,
  GPT-6.1-Sol, GPT-6.1-Terra, GPT-6-Luna and Haiku 5.5) and keep a saved
  older choice ([#3426], [#3475], [#3485], [#3759], [#3806]). The accounts
  API returns a safe login failure code for a Codex account whose login
  failed; the accounts panel does not show it yet ([#3404]).
- **Codex conversations show named MCP calls** and their results, with links
  to the agents they start, as Claude conversations do ([#3554]). Model
  icons on stages turn only while their agent works, faster on a faster tier
  ([#3506]).
- **An orchestrator stopped by a Claude session limit resumes itself** once
  the limit resets, from the message it was working on ([#3417]).
- **Pipeline stage reads carry account and speed:** the configured and the
  actual account, speed tier and pin, the role's parameters and the prompt's
  length and hash ([#3412]).
- **A bounded store keeps the pictures that reports and tasks name,** so a
  picture stays readable after the checkout or scratch directory it came
  from is swept ([#3850]).

### Changed
- **A message sent while Claude is working reaches it during the turn.** On
  Claude Code 2.1.325, a decision and up to two follow-ups sent while a turn
  runs are handed to Claude at once, and it reads them at its next tool
  boundary in the order they were sent, as a Codex turn does. A seat's
  composed inbox keeps its members and images, and every message keeps its
  own receipt. A message whose write is uncertain is never written twice,
  and that agent's later messages go back to waiting for the turn to end.
  Other and unknown Claude Code versions, and hosts started after
  `LLV_CLAUDE_NATIVE_QUEUED_SEND=0` turns the change off, keep the earlier
  contained delivery: one ordinary operator message can still join the
  running turn at its next tool boundary ([#3822]), and further messages and
  a seat's composed inbox wait for the turn to end ([#3993]).
- **A Codex Cloud stage runs in the cloud or stops with its reason.** A
  failed Codex Cloud turn, a missing environment, a Cloud limit, a missing
  transport or exhausted availability retries no longer start the same
  stage on the local machine; the stage stops with the original reason, and
  running locally takes an explicit runtime override. A Claude Cloud stage
  keeps its one visible local fallback. A new environment can be created
  before it has connected to the registry: Delegatus waits for the
  confirmed `environment_offline` refusal within the stage deadline, and an
  environment that never connects is marked unavailable with its cause for
  30 minutes. `list_pipelines`, `get_pipeline`, stage reads and stage report
  acknowledgements carry `execution` with `requestedRuntime`,
  `executionRuntime` (`local`, `cloud`, `not-executed`, `unknown` or
  `local-after-cloud-failure`) and `reason`, and the board labels a
  retained local fallback ([#3936], [#3984]).
- **A write to the tasks store touches only the changed rows.** Creating,
  patching or noting a task no longer prepares and compares the whole task
  list: persistence compares only the rows the command identified, and
  readers reuse bounded cached projections that later revisions update
  row by row. The task list read API and every stored shape stay as they
  were ([#4008]).
- **The orchestrator decides the scope itself.** A vague ask gets a quick
  bounded scope check, and the seat then chooses direct work, a pipeline or
  a research stage. A narrow task declared before launch gets a short lane.
  Review rules let inherited defects and out-of-scope polish pass as notes.
  A brief no longer carries a fence that blocks its own acceptance, and
  shared lessons move into the role prompts ([#3758], [#3790], [#3906],
  [#3907], [#3944]).
- **Review history replaces the flow engine.** Earlier review rounds, their
  findings and exports stay readable in one archive on the desktop and the
  phone ([#3289]).
- **The task card no longer holds inline conversations or the big graph.**
  «Graph» opens full-screen, a not-started stage opens in the agent window,
  and pipeline columns are wider ([#3630]).
- **The Telegram file confirmation page puts the warning first,** with
  «Don't send» as the primary button ([#3416], [#3428]).
- **New Delegatus Connect relay targets answer in Codex Cloud by default,**
  with a single local retry after a confirmed Cloud failure ([#3377]).
- **A clean first run prints only what a new user needs:** 6 terminal lines
  where it printed 146 ([#3384], [#3252]).
- **Learned role rules stay plain sentences,** with a larger bound per scope.
  Role memory selection runs on OpenAI Decisions with a prompt checked by
  evals, and the rule selector finishes within the start. Learned rules are
  shared with a linked installation of the same operator ([#3570], [#3607],
  [#3611], [#3866], [#3893]).
- **The merge queue explains and keeps moving.** Ready pull requests keep
  being polled while a refresh holds capacity, a green pull request waiting
  for refresh capacity stays queued, a parked refresh releases its slot,
  a diverged PR that GitHub answers as `UNKNOWN` no longer stalls the queue,
  and a closed lane leaves it ([#3422], [#3431], [#3439], [#3489], [#3548],
  [#3673], [#3922]).
- **Codex stages start without the machine-wide skills list** ([#3908]).
- **A `state.sqlite` write costs a fraction of what it did.** Each process
  keeps one writer connection per database instead of opening three per
  write, and only the write's own commit waits for the disk. A one-row write
  went from about 14 ms to 0.7 ms on tmpfs and from about 45 ms to 5 ms on a
  busy ext4 disk ([#3960]).
- **Orchestrator seats are stored in `state.sqlite`** (collection
  `orchestrator_seats`) instead of `orchestrator-seats.json`: one row per
  seat, pending intent, revocation, lineage entry and history entry, and each
  distinct mandate or role table once. On a 2.4 MB record shaped like a busy
  installation's, finding a project's seat went from about 20 ms to about
  0.1 ms. On first start the file is imported and verified, then kept as
  `orchestrator-seats.json.imported-<release>`, and a directory with a README
  takes its place ([#3930]).
- **The forge cache is stored in `state.sqlite`** (collection
  `forge_links`) instead of `forge-links.json`: one row per repository,
  proposal page, pull request and issue number. A sweep page now writes the
  pull requests it read, about 0.26 MB to disk instead of the whole 2.6 MB
  file. On first start the file is imported and verified, then kept as
  `forge-links.json.imported-<release>`, and a directory with a README takes
  its place ([#3957]).
- **"Asks you" state is stored in `state.sqlite`** (collection
  `operator_asks`) instead of `operator-asks.json`: one row per ask, per
  message already sent and per scored text, and one for the month's spend. A
  spend settlement writes about 70 KB to disk instead of 1.5 MB. On first
  start the file is imported and verified, then kept as
  `operator-asks.json.imported-<release>`, and a directory with a README
  takes its place. A file that cannot be read is not imported: nothing is
  sent until it reads again, as before ([#3956]).
- **The project catalog is stored in `state.sqlite`** (collection
  `project_catalog`) instead of `project-catalog.json`: one row per
  catalogued transcript. On a catalog of about 20,000 transcripts, a scan
  that changes 22 of them writes about 0.6 MB instead of 15.6 MB. On first
  start the file is imported and then deleted, since it is a cache ([#3955]).
- **The lifecycle journal, the seat tick's run journal and the reset-credit
  ledger move into `state.sqlite`** (collections `lifecycle`,
  `seat_tick_runs` and `reset_credits`), out of `lifecycle-journal.json`,
  `seat-tick/runs.ndjson` with its per-project rings in
  `runs.ndjson.projects/`, and `codex-reset-credits.ndjson`. Reading the
  lifecycle journal went from about 8 ms to 0.1 ms. On first start each file
  is imported and verified, then kept as `<name>.imported-<release>` (the
  per-project rings as `runs.ndjson.projects.imported-<release>`), and a
  directory with a README takes the file's place.
  `conversation-monitor/runs.ndjson` stays a file ([#3948]).
- **The limits history, the reaper's authorship evidence and the handoff
  lineage are stored in `state.sqlite`** (collections `limits_history`,
  `reaper` and `handoff_lineage`) instead of `limits-history.json`,
  `reaper-state.json` and `handoff-lineage.json`. A limits poll writes only
  the current day of the series it extends, and a reaper cycle only the
  paths whose evidence changed. An edge one process records is now seen by
  the others. On first start each file is imported and verified, then kept as
  `<file>.imported-<release>`, and a directory with a README takes its place
  ([#3953]).
- **Role memory keeps each scope's history in rows of its own.** This
  release ships the new format with the move switched off; nothing moves
  until you turn it on, and turning it on is the point after which earlier
  releases cannot read that history ([#3834], [#3841], [#3857]).
- **Finished lanes' scratch and evidence copies are kept for seven days,**
  and expired temporary folders are removed, including ones with read-only or
  unreadable directories ([#3845], [#3894], [#3943], [#3945],
  [#3983]).
- **Optional memory limits for the service.** The service installer can set
  a soft memory ceiling, and resident workers share an RSS limit and restart
  between jobs when over it ([#3856], [#3871]).

### Fixed
- **A deploy request always gets a definite answer.** `deploy_exact_sha`
  judges green by the required checks on the requested commit, and a
  not-green refusal names those checks, says nothing ran and can be retried
  with the same `clientRequestId` once they pass. A busy answer names what
  holds the checkout (a live deployment, retention, an update or a pending
  restart), waits briefly for a holder that is about to finish, and keeps
  the same key retryable. After a control timeout the call reconciles
  admission under the original key and answers with the accepted
  deployment's id or that it was not admitted; only an unavailable
  reconciliation leaves the outcome unknown. An accepted deployment keeps
  its receipt when its completion wake cannot be restored, and replaying
  the same key later restores the wake without deploying again ([#4014]).
- **An exhausted Claude account is not chosen for new stages.** A Claude
  account whose usage window is at 100 percent and not yet reset counts as
  exhausted when a new stage picks an account, so the stage goes to another
  account or waits for the reset. A limit answer that is a
  stage's only output is recorded as that account's limit, and the stage
  recovers from it ([#4009]).
- **MCP calls no longer break with `ECONNRESET`.** The Delegatus tools'
  requests to the Viewer each use a fresh connection and no longer reuse a
  pooled keep-alive socket. Each side records its socket events, and a
  request cut mid-flight is recoverable: the Viewer reserves its identifier before any route runs, so
  repeating the call with the same `clientRequestId` (for `send_message`,
  `recoveryOnly: true`) either finds the stored outcome or is proven not to
  have run and can be sent again ([#3937]).
- **A Claude agent's background job survives a planned restart of
  Delegatus.** A test runs a real planned succession of a Claude host and
  requires that the host, its background job and the active turn survive and
  that the job's result is delivered once. When a host is stopped after all,
  the stop's record now names the caller (Claude or Codex adoption, startup
  demotion or terminal recovery) and the reason the claim was refused
  ([#3982]).
- **Messages reach agents.** An operator's message reaches an idle agent in
  seconds, a running Claude turn at its next tool boundary, and a seat tick
  reaches an active Codex turn. A message surfaced mid-turn is marked
  delivered. A send that fails tells its sender at once, a consumed message
  leaves the spinner, and a message to a dead stage fails at once without
  blocking the stage's restart. Delivery no longer waits for unrelated
  recovery or nested registry reads, and text keeps its spaces and whole
  words through Codex, storage and dictation ([#3518], [#3523], [#3524],
  [#3525], [#3543], [#3637], [#3667], [#3721], [#3736], [#3785], [#3798],
  [#3812], [#3814], [#3822], [#3863]).
- **Orchestrators and agents survive restarts.** Orchestrator connections and
  MCP tools are restored after a Viewer restart, and agents keep their
  Delegatus tools across a restart or update. Seats whose host died in a
  deploy receive messages again. A rotated seat gets the current mandate
  version. A member's message never binds the owner's seat for good, and a
  fenced seat keeps its Telegram grant. Agents started directly resume
  after a deploy cut, Claude recovery keeps its queue, and a background
  Claude turn reports its completion ([#3308], [#3480], [#3597], [#3616],
  [#3617], [#3709], [#3718], [#3733], [#3789], [#3852], [#3853], [#3926],
  [#3975]).
- **Pipelines publish, retry and recover by themselves.** A successor lane
  publishes into the PR of a closed lane and against its own base branch. A
  passed stage whose publication the hook refuses goes back to its producer.
  Publication retries after 1, 5 and 15 minutes, survives long checks, false
  input drift, a slow privacy re-scan and transient GitHub 403s, and keeps
  an established test refusal. A stage at «model at capacity» moves to
  another allowed account, a suspended stage can move to another engine,
  mechanical stops retry themselves, and a stage launch survives write
  locks, role-memory overload and controller deadlines. A lane whose
  worktree was removed resumes from its branch. A lane that waits on its
  seat no longer says it waits for you ([#3260], [#3273], [#3314], [#3373],
  [#3380], [#3409], [#3411], [#3435], [#3436], [#3469], [#3470], [#3486],
  [#3503], [#3504], [#3509], [#3515], [#3519], [#3529], [#3534], [#3535],
  [#3537], [#3544], [#3547], [#3549], [#3553], [#3557], [#3560], [#3561],
  [#3562], [#3575], [#3582], [#3584], [#3588], [#3613], [#3629], [#3638],
  [#3663], [#3665], [#3678], [#3691], [#3693], [#3735], [#3743], [#3772],
  [#3774], [#3778], [#3794], [#3815], [#3816], [#3870], [#3897], [#3898],
  [#3918], [#3924], [#3954], [#3970], [#3973], [#3998], [#4003]).
- **Long checks finish cleanly.** A stage waits on a long check with one
  blocking wait that settles as soon as the check succeeds and finds its log
  after a restart; recorded checks survive a stage yield, free their
  capacity, and a broken receipt no longer blocks a verdict ([#3392],
  [#3507], [#3558], [#3634], [#3635], [#3670], [#3919]).
- **Seat wakes and the merge queue keep moving.** A slow source can no longer
  use the whole seat-check deadline, seat checks run one or two projects at a
  time, scheduled wakes progress under load, and the tick alarm writes its
  card once per episode. A completed lane delivered by another stops asking
  for a merge every tick, the «unmerged lane» signal ignores merged PRs and
  research lanes, an answered decision with a closed target stops reading as
  waiting, and monitor cards stay closed. Auto-merge tells a GitHub timeout
  from a signed-out CLI, finds the App credential whatever the repository
  name's case, and recovers a red main before the normal sweep ([#3383],
  [#3394], [#3438], [#3467], [#3472], [#3476], [#3496], [#3510], [#3511],
  [#3533], [#3633], [#3655], [#3657], [#3773], [#3787], [#3920], [#3958],
  [#3997], [#4000]).
- **The Viewer stays responsive with many agents.** Board, registry,
  archive, role memory, curation and task reads no longer decode the whole
  history on every pass; memory held by registry snapshots, archives and
  host event windows is bounded, and idle hosts release theirs; and a stack
  profile is taken on any pause over 5 seconds. On one production
  installation the archive held in memory went from about 800 MB of decoded
  data to its structure only ([#3445], [#3455], [#3464], [#3492],
  [#3505], [#3522], [#3528], [#3559], [#3595], [#3603], [#3608], [#3609],
  [#3618], [#3646], [#3658], [#3671], [#3674], [#3683], [#3697],
  [#3703], [#3708], [#3712], [#3714], [#3722], [#3723], [#3725], [#3734],
  [#3771], [#3804], [#3808], [#3810], [#3823], [#3828], [#3835], [#3837],
  [#3842], [#3843], [#3844], [#3846], [#3851], [#3868], [#3878],
  [#3881], [#3882], [#3884], [#3885], [#3887], [#3888], [#3889], [#3911],
  [#3941], [#3946], [#3951], [#3971], [#3972], [#3977],
  [#3980], [#3988], [#4001]).
- **Agents keep running through trouble.** A failed write of an agent's
  saved state is retried, supervisors keep a low out-of-memory score while
  heavy children keep a high one, a curator host that already exited is not
  reported as a failed retirement, and relay and project-aware tool reads
  answer under load. A forge `gh` shim cannot call itself in a loop,
  stopping a gone agent removes its resource scope, a finished native Codex
  process keeps its stderr for diagnosis, and lane provisioning no longer
  needs GNU `timeout`, so it works on macOS ([#3400], [#3425], [#3433],
  [#3437], [#3442], [#3468], [#3686], [#3732], [#3780], [#3800], [#3915]).
- **The relay answers truthfully.** A relay action in a group ends with a
  definite answer, a request never fails on «relay store is busy», a
  finished answer reaches the chat while an earlier receipt is unsettled,
  requests with extra media in history keep running, a stopped owner relay
  stops claiming requests, late deliveries reach a final state, bridge
  reports answer truthfully when Telegram bookkeeping is deferred, and
  markdown renders in Telegram ([#3391], [#3463], [#3465], [#3604], [#3645],
  [#3813], [#3855], [#3939], [#3985], [#3989]).
- **Deploys and updates.** A deploy waits for a slow-starting runtime host
  instead of rolling back after 15 seconds, a stuck start is bounded and
  raises an alarm, launcher port probes no longer hang on a client
  connection, a cancelled optional check never marks a revision red, an
  update from an older schema can read accounts before it takes over,
  self-update accepts commits merged in parallel, release retention stops
  growing without a bound, and a rollback reader is ready for the next
  pipeline format ([#3418], [#3457], [#3516], [#3540], [#3580], [#3672],
  [#3676], [#3681], [#3942]).
- **The interface.** Documents linked from messages open the right file, the
  phone keeps its list and queue in view after a refused send, a queued
  creation card stays until its result, a finished audit's conversation
  opens, the conversation shows the model the agent actually runs on, and the
  phone composer shows whole lines with the keyboard up ([#3382], [#3386],
  [#3705], [#3727], [#3799], [#3929]).
- **Dictation keeps the start and the tail of a long message** and leaves a
  trace when it breaks ([#3990]).
- **Reading and searching stay correct and quick.** Log reads keep multibyte
  characters whole, transcript search indexes only the appended tail, the
  session reader skips a line nested deeper than 64 levels with a note,
  read-aloud checks its limit before copying, and a voice setting change no
  longer freezes the Viewer ([#3449], [#3450], [#3452], [#3453], [#3459]).
- **Disk stops refilling.** The automatic cleanup removes what it should,
  stage temporary files stay under managed retention, low disk raises an
  alarm, and the final retention step admits its own cleanup's changes
  ([#3473], [#3792]).
- **Data on macOS.** Archived endings and the runtime image quota behave the
  same on the oldest SQLite macOS ships ([#3858], [#3931]). Local start
  imports the worktree map without failing on duplicate or empty keys
  ([#3959]).
- **Tasks and tools.** A task's hold kind is read without regard to case, and
  the reply warns when an unsupported hold kind drops its date. A lane's
  source can be changed through MCP. Pull request links are deduplicated
  across repository renames, and the `update_task` description says a first
  pin needs a position ([#3402], [#3429], [#3538], [#3726], [#3728]).
- A prototype lane parks when its critic's rounds run out instead of
  publishing ([#3531]). Proactive mode in full autonomy covers the next slice
  ([#3446]). Removing
  an account with a large history is quick ([#3421]). An accepted spawn is
  readable by its conversation id before its transcript exists ([#3424]).
  An approved bug report publishes after the seat rotates ([#3536]). The
  controller records time before start, the time split, repeat reasons, the
  task class and acceptance ([#3909]).

### Security
- **A project's `.env` can no longer override agent credentials.** The
  managed engine waiters ran Bun in the project folder, and Bun loaded that
  folder's `.env` even though the launcher had filtered those values out.
  Both waiters now disable automatic dotenv loading ([#3462]).
- **Passkey sign-in behind a proxy uses an explicit public origin**
  (`DELEGATUS_PUBLIC_ORIGIN`) with exact host and origin checks; forwarded
  headers cannot choose it ([#3680]).
- **Workspace checks come before work.** Starting a pipeline from a link
  checks the caller's workspace before any forge or task read, revoking a
  member fences their claims while adoption is unfinished, and a Codex
  account move with a missing ancestor is refused ([#3263], [#3744],
  [#3895]).
- A private agent brief that had been committed is removed from the
  repository ([#3656]).

### Maintainer notes
- **Checks and CI.** Heavy CI runs only for pull requests into main, and
  work batches collect on `batch/*` branches. The stable `runtime-gate`
  waits for `bun-runtime` and the newest Codex version on ordinary pull
  requests, and CI checks the three latest Codex versions. A nightly
  workflow runs the full test suite. The pre-push privacy gate scans what a
  branch adds, touched tests block only failures that are new against the
  merge base, completed test files are reused after an interruption, and
  gate units get a task limit. The CI typecheck stays within its memory,
  and the macOS newcomer, darwin identity and Windows native jobs have room
  to finish. A CI step that names a missing test path fails instead of
  passing with fewer tests, a test refuses tracked sources with NUL bytes, and
  `--require-known-values` reads the committed fingerprint catalog by
  default ([#3387], [#3401], [#3432], [#3501], [#3571], [#3598], [#3648],
  [#3694], [#3840], [#3860], [#3872], [#3899], [#3933], [#3935], [#3940],
  [#3961], [#3991], [#4006], [#4012]).
- **Releases and batches.** A release tags only a commit already on main,
  and its publish stage has a sanctioned path to push the approved tag.
  Batch validation checks the real merged tree and survives main-only
  refreshes, merger permissions match the batch procedure, batch squashes
  are made locally under a no-reply identity, and the batch script works
  with the installed `gh` ([#3414], [#3527], [#3573], [#3628], [#3679],
  [#3701], [#3766], [#3769], [#3999]). The deploy procedure takes its
  protected-host capture from a read-only census ([#3631], [#3649]).
- **Tests.** Tests never resolve the operator's real account homes and leave
  no keep markers outside their temp roots. Flaky and red tests on main are
  fixed or honestly removed ([#3348], [#3388], [#3389], [#3390], [#3403],
  [#3441], [#3447], [#3451], [#3478], [#3482], [#3488], [#3490], [#3499],
  [#3513], [#3539], [#3542], [#3550], [#3569], [#3578], [#3605], [#3642],
  [#3651], [#3669], [#3745], [#3748], [#3750], [#3770], [#3775], [#3777],
  [#3819], [#3821], [#3873], [#3876], [#3913], [#3914], [#3938], [#3947],
  [#3964]).
- **Code and docs.** One shared file snapshot cache replaces three copies,
  unused components and capture scripts are removed, CONTRIBUTING matches
  the current App permission and required checks, and the agent skills,
  mandate and docs teach pipeline review stages. Isolated performance runs
  clean up after themselves ([#3298], [#3397], [#3405], [#3406], [#3474],
  [#3526], [#3610]).
- **Design documents and analyses:** task summary and timeline, voice call
  reconnect, the per-project relay clone, install and first run, team memory
  and workspaces, the temporary data lifecycle, Viewer stalls, seat
  behaviour under the tick, briefs that forbid too much, and learning from
  operator prompts ([#3393], [#3565], [#3586], [#3739], [#3847], [#3864],
  [#3817], [#3883], [#3917], [#3923]).
- Merge batches and integrations that landed these changes: [#3413],
  [#3423], [#3430], [#3434], [#3371], [#3483], [#3494], [#3498], [#3555],
  [#3579], [#3581], [#3659], [#3666], [#3848], [#3865], [#3886], [#3892],
  [#3910], [#3963], [#3967], [#3994], [#4002], [#4004], [#4010], [#4017],
  [#4019], [#4020], [#4021].

### Downgrading
- A version older than this one finds a directory where
  `orchestrator-seats.json` was. It reads that as a seat record it cannot
  establish: no seat is authorized and no seat host is retired, and its next
  designation fails on the directory. Upgrade again to recover. Replacing the
  directory with the `orchestrator-seats.json.imported-*` copy also works, but
  loses seat changes made since the upgrade. Deployed releases rolled back
  through the release fence get the file written back for them automatically,
  and the designations they make are merged at roll-forward.
- A version older than this one finds a directory where `forge-links.json`
  was. It reads that as an empty forge cache, so pull request and issue
  chips disappear, and its sweep cannot write. Upgrade again to recover, or
  replace the directory with the `forge-links.json.imported-*` copy. Deployed
  releases rolled back through the release fence get the file written back
  for them automatically, and their newer readings are merged at roll-forward.
- A version older than this one finds a directory where
  `operator-asks.json` was. Its classifier reads that as a file it cannot
  read and sends nothing, memory decisions cannot record their spend, and the
  board shows no asks. Upgrade again to
  recover, or replace the directory with the `operator-asks.json.imported-*`
  copy, which loses the asks and spend recorded since the upgrade. Deployed
  releases rolled back through the release fence get the file written back
  for them automatically, and what they record is merged at roll-forward.
- A version older than this one finds no `project-catalog.json`. Its first
  scan describes every transcript again, which takes longer once, and then
  writes the file as before. Upgrading again imports that file.
- A version older than this one finds directories where
  `lifecycle-journal.json`, `seat-tick/runs.ndjson` and
  `codex-reset-credits.ndjson` were. Its lifecycle surfaces (the
  `lifecycle_events` tool, the digest and the projector) report the journal
  as unreadable, its seat tick checks fail to record their line, and its
  reset-credit redemptions answer `recorded: false`. Upgrade again to
  recover. Replacing a directory with its `.imported-*` copy also works, but
  loses what was recorded since the upgrade. Deployed releases rolled back
  through the release fence get the files written back for them
  automatically, and what they append is merged at roll-forward.
- A version older than this one finds directories where
  `limits-history.json`, `reaper-state.json` and `handoff-lineage.json` were.
  It reads each as empty: the burndown shows no recorded history, every
  finished worker stays pinned as unverified on the board, and older handoffs
  lose their links. It cannot save new samples, evidence or edges, and its
  reaper cycle fails at the evidence write. Upgrade again to recover.
  Replacing a directory with its `<file>.imported-*` copy also works, but
  loses what was recorded since the upgrade. Deployed releases rolled back
  through the release fence get the files written back for them
  automatically, and what they record is merged at roll-forward.

## [2.0.0] — 2026-10-27

### Breaking change
- **MCP `create_task` requires `dueAt`.** In 1.16.0 the date was
  optional. A `create_task` call without `dueAt` (or with an empty or null
  one) is now refused with `TASK_DUE_REQUIRED`, and a date in the past is
  refused too. Agents that read the tool schema adapt on their own; a
  script or integration that creates tasks without a date must now pass a
  future `dueAt` ([#3269]).

### Added
- **Due dates on tasks.** Tasks that agents and people create carry a
  date. An agent that creates a task must give `dueAt` (see Breaking
  change above). A task you create in the composer gets a date 72 hours
  ahead, rounded up to the hour, shown in the composer; you can pick
  another date or clear it back to the default. Cards Delegatus creates
  itself, such as release, maintenance and system-run cards, can have no
  date. Moving a date that has already passed needs a reason and is
  recorded as a slip. The seat is woken about overdue tasks, ordered by
  priority and then age, once per date and again every 24 hours. Tasks
  from before this release that have no date stay undated and never
  become overdue; older tasks that already have a date keep it and become
  overdue once it passes while they are open ([#3256], [#3267], [#3269]).
- **Review a lane's changed files with line comments.** Comment on lines
  of the files a lane changed and send all comments to the responsible
  agent as one message. The review sheet reads the send receipt in the
  composer's own words: delivered, not delivered (with Retry), or delivery
  unconfirmed (with Re-check delivery) ([#3257]).
- **Workspaces restrict what team members see.** Every route a signed-in
  person uses checks the workspace of the project it touches, and lists,
  usage totals and spawn suggestions only include the projects that
  person can read. The owner keeps full access. Owners place existing
  members, change their roles and remove them; owners and workspace
  managers invite a person straight into a workspace. A person with no
  workspace opens the Team page ([#3255]).
- **Delegatus memory reaches seats and operator conversations.** Seats
  and conversations you hold directly remember through Delegatus rules,
  with project and machine rules and `leave_lesson`. When the memory
  source is set to Claude and Codex notes, new engine notes are imported
  periodically (every 24 hours by default, 0 turns it off). A weekly
  metrics script measures how the rules are used ([#3227]). The memory
  source switch has its own row in Settings with its four states (off,
  importing, draining, on), the guide explains them, and the rules window
  points to the row when the engines setting pauses the rules ([#3249]).
- **Move memory and settings to a new installation.** `delegatus export`
  writes a checksummed bundle, sealed by default with a passphrase shown
  once (`--plain` for a pipe); `delegatus import` first shows a dry run
  with a diff, then applies it with a checkpoint. Accounts arrive signed
  out with their bindings and become active after you sign in; the
  accounts panel shows a checklist. No credential is read or copied
  ([#3233]).
- **Shared role rules, first slice.** Releases can ship a reviewed pack of
  shared role rules. An installation renders them only after you tick
  the swarm option in the telemetry settings; it is off by default, and
  the pack in this release is empty ([#3262]).
- **Choose the microphone and the speakers for voice mode** inside
  Delegatus, remembered per browser. The voice status shows the
  microphone in use, and a notice appears when a chosen device is gone
  and the default takes over ([#3243]).
- **Approved MCP tools join a new voice call** on both voice backends
  without rebuilding the app. A tool that acts runs only after a yes that
  names the action, at most one send per operator turn ([#3251]). A dry
  run of a stdio voice tool also works on macOS, Windows and Linux
  without bubblewrap after an explicit owner confirmation shown in
  English or Ukrainian ([#3258]).
- **Sound captions.** Each Delegatus sound shows a short toast on the
  right, beside the panel of things that need you, that says what the
  sound means. Toasts last two seconds, at most four at a time; the phone
  layout has none ([#3228]).
- **Codex CLI updates itself.** Once a day Delegatus checks for a new
  stable Codex CLI, installs it into a private location, checks that its
  app-server protocol and the native message queue still work, and
  switches only while no Codex agent runs. A failed check rolls back,
  and a seat notice reports success or the failing check ([#3254]).
- **Pipeline checks and review stages can run in Codex Cloud.** For a
  project with a Codex Cloud environment configured, a lane's checks run
  there by default and the result is decisive; when Cloud is unreachable
  the checks fall back to local ones. A Checks row on the lane menu
  (board and phone) chooses per stage, lane or project ([#3330]). A
  read-only Codex review or verify stage can run in Codex Cloud on the
  lane branch with an explicit model; the setting is off until a project
  names an environment ([#3302]).
- **`delegatus doctor [--json] [--port <n>]`** prints read-only onboarding
  diagnostics in English or Ukrainian, with no paths, credentials or raw
  errors in its output ([#3295]). The installer wizard notices old state,
  searches the project picker, and offers clearer newcomer defaults
  ([#3304]).
- **Worktree drilldown.** The resources footer opens a read-only list of
  every retained worktree with its task, size, the reason it was kept and
  when it was observed ([#3264]).
- **Scheduled board maintenance can be limited to weekdays and hours** in
  a time zone you choose. It stays off by default ([#3321]).
- **The memory cap of an agent can be set per project, role and stage.**
  The effective cap and where it came from show on conversation and stage
  cards and in the launch reply; a request above the machine budget is
  clamped ([#3212]).
- **Orchestrator report log shows who wrote each report** and links to the
  source conversation ([#3283]).
- **A Telegram post can go out through a paired Celestia clone,** with no
  bot token for that path. The clone is tried first for plain messages,
  the bot takes over when it cannot send, and a rate-limit answer says
  when to retry. It takes effect once the paired clone supports the send
  endpoint ([#3223]).

### Changed
- **Unpinned work prefers the account whose quota window resets soonest**
  when its balance is above 25 %; smaller balances stay fallbacks. Claude
  windows are read fresh and shown beside Codex ([#3241]).
- **Codex service-tier refusals name the model,** the accounts checked
  and the tiers and alternative models each offers ([#3356]).
- **The worktree sweep removes only worktrees Delegatus created.** Others
  are kept as not created by Delegatus unless you set
  `LLV_WORKTREE_SWEEP_FOREIGN=1` (or the `DELEGATUS_` alias) ([#3246]).
- **The seat prepares a bug report draft without asking first** and asks
  only before anything is published, for the exact text ([#3379]).
- **Seat wakes list every lane waiting on the seat,** oldest first, and
  keep waking at the project's cadence while one stays parked ([#3351]).
- **Every operator correction leaves a lesson.** The seat and every stage
  role record it the same turn, and the curator reviews corrections
  first ([#3200]). A new lesson never evicts an existing one: scopes keep
  headroom, the curator integrates and restores guidance before archiving
  for budget, and a one-time recovery restores earlier budget archives
  ([#3340]).
- **Opening a conversation animates without a jump:** the desktop window
  fades in together with its field, and on the phone the transcript fades
  in where it rests and the skeleton waits 200 ms. Reduced motion has
  no fades ([#3305]).
- **The memory profile opens promptly,** shows "Reading…" until it has
  answered, and shows the Delegatus role icon beside each role ([#3358]).
- **The merge queue refreshes only the PR it is about to merge,** once
  when its red check predates a newer main. A lane held in waiting-checks
  with settled green required checks releases the repository slot and
  merges; a branch that is behind main is refreshed through Delegatus's
  own lane and no longer through GitHub's update-branch. Classic and
  inherited ruleset checks are validated, and a merge counts only once
  landing is confirmed. Refresh lanes run as a merger on Sol with
  ultrafast reviews, falling back to priority ([#3238], [#3301], [#3337],
  [#3346], [#3370]).
- **Local check gates run below the Viewer** in CPU priority and are
  capped by measured load; old work gets a bounded turn in the queue
  ([#3338], [#3353]). A gate runner that is overloaded falls back to the
  local machine ([#3306]).
- **A briefly locked database no longer parks work.** Check-queue
  admission ([#3315]), stage spawns ([#3342]) and the file scanner
  ([#3271]) wait for the lock inside one deadline instead of parking or
  exiting.

### Fixed
- **Viewer startup after a deploy finishes in minutes** and no longer
  stalls the event loop for 0.5 to 0.9 s while the agent registry is
  read: on a 9,190-host registry three measured boots were ready in 211
  to 498 s, where the deployed build was not ready after 600 s
  ([#3236]). The conversation catalog answers its first request before
  refinement (a median of 2.9 s to 2.1 s on a 183-transcript corpus)
  ([#3281]). A successor Viewer activates during a release handover
  without SQLITE_BUSY ([#3378]). History projection reads finish under a
  steady pipeline write rate ([#3341]). Dev startup survives a truncated
  `tsc --showConfig` answer ([#3312]).
- **Messages are delivered across restarts.** A delivered operator message
  leaves the pending queue and no longer waits for Codex confirmation
  ([#3357]); explicit messages are delivered while a restart still
  reconciles unrelated sessions ([#3334]); a seat wake keeps its progress
  after uncertain delivery, expiry and orchestrator succession ([#3361]).
  Owner relay turns have no two-minute cap, retry once after a restart,
  keep the real failure cause, and send late answers through the clone
  route ([#3210], [#3332]).
- **The seat is woken reliably.** A deploy-settled wake is not starved by
  a seat tick pass that outlasts its interval ([#3231]); a tick finishes
  while lanes keep moving, without cancelling its evidence refresh
  endlessly ([#3372]); seat auto-rotation works from the seat tick
  ([#3270]). With no owner relay paired, wakes stop asking to resend a
  decision-form Telegram post ([#3285], [#3324]).
- **Pipelines recover on their own.** A stage held by an account usage
  guard waits for the reset without about seventy restarts and its one
  replacement settles ([#3215]). A stage never waits forever on an idle
  earlier host whose stop captured running processes ([#3219]), and a
  finished lane retires its agents' hosts on every terminal path
  ([#3268]). Startup recovery replaces a stage attempt whose recorded host
  process is gone ([#3303]); a passed stage on an already published head
  advances without publishing again ([#3328]); settlement stages tracked
  deletions under ignored directories ([#3248]); a passed stage parks
  after 15 minutes when settlement admission stalls ([#3323]); a stale
  or abandoned producer repair turn no longer blocks resolve-decision and
  retry-stage ([#3261]); skip-stage republishes a settled publication
  failure ([#3322]). A fresh pipeline worktree has usable dependencies
  before its first commit ([#3311]).
- **A lost agent host names its cause.** Every host's exit code, signal
  and sender are recorded ([#3354]); a Codex callback-listener failure
  shows its real cause and retries when nothing was dispatched ([#3214],
  [#3266]).
- **Containers and other platforms.** Test runs and gates work on a Linux
  host without a user systemd manager ([#3278]); a structured Claude
  launch as root in a container passes `IS_SANDBOX` and shows the real
  cause when refused ([#3280]); an unreadable credential store, such as the
  macOS Keychain, is no longer reported as an absent login ([#3307]); a terminal Codex launch
  gets the Viewer tools over HTTP, also when Delegatus runs with an access
  key ([#3235], [#3240]); a stdio MCP process never leaves a half-created
  receipts database ([#3242]); a dead owner from another PID namespace no
  longer holds the head of the CPU admission queue ([#3325]).
- **Interface fixes.** The board header fits a 640 to 700 px window
  ([#3279]); the phone conversation bar never cuts a word without an
  ellipsis ([#3344]); phone links wrap at words and full paths fit
  ([#3276]); an open conversation of a retired orchestrator shows a
  "Previous orchestrator" banner with a link to the current seat and
  keeps drafts and failed messages without sending them to the retired
  recipient ([#3336]); the issue-report preview quotes marker-like lines,
  including lookalike letters and bidirectional controls, and renders
  backticks correctly ([#3352]).
- **Voice.** The call holds orchestrator reports while you speak or a
  request is in flight ([#3229]); harmless creative requests are answered
  instead of refused ([#3291]); reading orchestrator messages with an
  unlisted `since` argument no longer fails ([#3284]).
- **Releases and links.** The automatic release settles a stale record for
  a done task and reads the real latest tag ([#3230]); release
  verification reads exact image manifests and dist-tags ([#3322]). A
  scanned conversation row regains its task and stage, and a pending
  question reaches liveness and activity with consistent option numbers
  ([#3316]). Explicit pipeline ids read from the hot or archive store, and
  a completed lane keeps unresolved task-finish marks until receipts
  exist ([#3313]).

### Security
- **Local file previews are limited to projects, their worktrees and stage
  scratch.** A home folder is no longer a preview root ([#3207]).
- **Operator authority comes from a verified credential,** not from
  `Sec-Fetch-Site`. A keyless solo page gets a signed, HttpOnly session
  cookie; claiming a team turns solo sessions off ([#3207]).
- **npm update archives are verified against their provenance** before they
  install ([#3207]).
- **Telemetry opt-outs accept `false`, `off` and `no`,** and the notices
  stay hidden while telemetry is locked off ([#3207]).
- **Three high dependency advisories are cleared:** body-parser 2.4.0,
  Happy DOM 21 and Zod 4.6. The local braces patch stays, and its
  allowlist entry is revalidated until 2026-11-02 ([#3350]).
- **The privacy publication gate inspects from the merge base** when the
  given base is not an ancestor of the candidate ([#3253]).

### Maintainer notes
- Proactive mode inside full autonomy, groundwork only: the episode flag
  and authority, a bounded allowance and provenance, and authority checks
  after waits. Starting it remains disabled ([#3244], [#3318]).
- Agent-run pre-push hooks and the touched-test comparator go to the remote
  gate runner when one is configured ([#3272]). An offline park and
  restore round-trip proof exists for a stopped, clean pipeline checkout
  ([#3296]).
- Duplicate mechanisms (database identity, durable JSON, null-only
  transport, recorded identity, capped backoff) merged into one
  implementation each ([#3347]). Lifecycle digest cursors are keyed
  SQLite reads ([#3274]). The retired SchemeBoard and an ambiguous privacy
  fingerprint are removed ([#3282]). Fixes written in Codex Cloud: a
  board re-render when one reader gains focus, MCP titles in both
  languages, narrow-shelf card controls and several test harness repairs
  ([#3320]).
- Tests that only asserted phrases in prompts and instructions are removed
  and the rule is recorded in `AGENTS.md` ([#3329]). Reviewer and builder
  scaffolds carry a persisted-records-and-recovery check ([#3365]).
- Already-fixed issues are pinned with regression tests written in Codex
  Cloud ([#3275], [#3277], [#3286], [#3292], [#3310], [#3317], [#3319]).
- Test repairs: red-on-main fixes ([#3259], [#3294], [#3300]), voice
  `liveSession` ([#3239]), `limits.test.ts` ([#3247]), the minimum macOS
  SQLite job ([#3234]), `bindings.test.ts` ([#3237]), the real-Codex
  queue compaction tests ([#3309], [#3339]) and the
  `parkedPublication.test.ts` typecheck ([#3343]).
- Swarm usage stats on the landing site have a verification matrix
  ([#3288]).
- Design and research documents: Git-first pipelines with GitHub as an
  optional adapter ([#3376]), checks and stages in Codex Cloud and Claude
  Code cloud sessions ([#3299], [#3349]), due dates ([#3256]), remote gate
  runner ([#3196]), pipeline from a conversation and task timeline
  prototypes ([#3327], [#3331]), relay trusted requesters and bug report
  offer ([#3293], [#3326]), and card progress, task size, Copilot stage
  engine and worker browser control ([#3297]). A merge queue research
  report accompanies the queue fix ([#3301]).
- The 1.16.0 changelog, version and README pictures reached main after
  that release was tagged ([#3232]).

## [1.16.0] — 2026-10-23

### Added
- **Turbo («Форсаж») for a project's Codex work.** A switch beside Full
  autonomy in the seat tick panel raises every running Codex conversation
  of the project to the fastest tier its account offers (Ultrafast where
  listed, otherwise Fast). Running turns stop at the next step boundary
  and continue, at most three switches at a time. Turning it on needs a
  confirmation, and it runs for the 1, 2, 4 or 8 hours you choose, or
  until you turn it off. The seat is told when Turbo starts and ends, and each wake carries
  a Turbo line while it is on. Without a separate paid-credits approval,
  given only from your own browser, Turbo never spends purchased credits:
  an account that holds credits returns to its previous tier at 90 % of
  its session or weekly window. Turbo off puts every switched conversation
  and stage back on its previous tier. Claude is not affected ([#3194]).
- **Workspaces, first slice.** The owner can group projects into named,
  coloured workspaces from the new Team → Workspaces tab and from a page
  per workspace: create, rename, delete an empty one, add and remove
  projects, and move a project out of Unassigned. A switcher in the rail
  header (and in the phone's Projects sheet) filters the board to one
  workspace or shows all of them grouped. A workspace restricts nothing
  yet; members, access and per-workspace settings come in later releases
  ([#3133]).
- **Task cards show the provider limit a task has spent.** A small scale on
  the card's state line estimates the share of each account's weekly
  window the task's conversations used; the popover breaks it down per
  account and shows Claude's five-hour window while the task runs. The
  figures are approximate ([#3151]). Codex limit history now records only
  each account's own readings, so another account's usage no longer leaks
  into a chart or an estimate; older Codex history whose account cannot be
  proved is set aside ([#3155]).
- **Several Telegram bots.** Beside the bot that receives messages you can
  add bots that only post («Add another bot»), and choose per chat which
  bot posts there («Posts as»). A post goes out through a bot that is a
  member of the target chat and moves to the next bot only when Telegram
  refuses it, so a message is delivered by one bot at most ([#3139]).
- **A refused Telegram file can still go out with your confirmation.**
  When a document or media send is refused by a content check, the refusal
  carries a ten-minute confirmation link. You review the file, its hash,
  the destination chat and the reasons, and approve exactly that send.
  Any change to the file or the chat, a replay or an expired link refuses
  it ([#3204]).
- **Voice tools, first slice.** An agent can propose a tool for the voice
  companion; you approve it in the new Tools section of the voice
  settings, store its secrets separately, and try it with a dry run before
  anything uses it ([#3157]). Only you can approve, from a signed-in
  browser session, and a tool receives only the secrets it names
  ([#3188]).
- **A dropped voice call can be resumed.** When the connection drops, the
  call offers Reconnect for 30 minutes, also after a page reload or a
  Delegatus restart. The resumed call keeps the same conversation, the
  dictation history stays, and the earlier part of the call returns into
  the call's context ([#3197]).
- **Past voice calls can be reopened.** After a call, also after a page
  reload, the character opens the newest retained call with its actions:
  when each happened, the project, whether a request was sent and
  delivered and, if not, why in your language, with a link to the
  orchestrator conversation it went to. With more than one call, a
  picker opens any of them. The list carries no words of the call
  ([#3218]).
- **New sounds.** The sound map uses the «Wood» palette for asks, finished
  work, pipelines, failures and launches; the original typing sound stays,
  and an «Agent typing» checkbox turns it off. Mute, volume and call music
  are unchanged ([#3193]).
- **Composer attachments up to 100 MB per file** (200 MB per message, was
  20 MB). Large files upload with progress and retry in place on desktop
  and phone, and the agent receives a file only once it is complete
  ([#3179]).
- **Decision forms fold and list newest first.** The header of the open
  form folds it back to its row, and the desktop column and phone sheet
  show the newest form first ([#3160]).
- **A setting for what leaves your machine.** Memory profiles and voice-call
  summaries now run through Claude Code, and limits are read through
  Claude Code's `/usage` first. A direct Anthropic usage request made with
  your subscription needs the new «What leaves my machine» switch in
  Settings: off on new installations, kept on where direct usage already
  worked ([#3177]).

### Changed
- **Stages wait in CPU admission by task priority**: high before normal
  before low, first come first served within a level. The queue shows the
  priority ([#3129]).
- **Phone composer.** The model chip and Context toggle sit at the left of
  the tools row, attach, call, dictate and send at the right, and only the
  left group gives up width ([#3162]).
- **Owner relay requests get ten minutes end to end**, and a ready answer
  goes out at once. A request that runs out of time gets a plain timeout
  reply ([#3209]). Owner relay turns fetch the attachment of the message
  the owner replied to ([#3178]).
- **Learned rules are fixed for an attempt.** A stage reads the same rule
  block on every start of one attempt. A report can say which delivered
  rules applied or misled, and only delivered rules are accepted
  ([#3191]).
- **The orchestrator's instructions describe maintenance work**: report
  first, widen in steps, compare models on the same snapshot, and keep
  deletions to small lanes ([#3143]).
- **A pull request is refreshed after its last fix.** When a review budget
  ends on a fix, the PR body gets the fixed head, that fix's checks and a
  line saying the fix was not reviewed again ([#3199]).
- **Finished lanes free their space sooner.** A clean finished checkout
  whose commits are all on the remote is removed after one hour ([#3173]);
  a checkout held only by conversations that are all gone is freed
  ([#3154]); a stage's scratch, export and temp folders are removed when
  its attempt settles, with a size cap and a bounded sweep ([#3217]).
- **Quieter logs.** Repeated state-lock deferrals and «still scanning»
  lines are summed every five seconds with counts ([#3201]).
- **Fewer pauses in the Viewer.** Page renders stopped decoding the agent
  registry tens of thousands of times a minute; on a copy of a large
  installation the share of loop gaps over 500 ms fell from about 9 % to
  zero ([#3140]). Role memory refresh, the seat tick check, registry reads
  and auto-merge work in bounded steps ([#3125]), and pipeline history
  reads keep progress across retries and share one read between
  concurrent callers ([#3166]). The worktree sweep and the controller's
  jobs work in small slices that scale with what changed instead of with
  the number of worktrees, and a kept worktree is rechecked when its
  retention ends ([#3208]).
- **Agents run in a signal sandbox where Linux allows it.** A managed
  agent cannot signal processes outside its own tree; where the boundary
  cannot be set up, the agent starts as before and its launch reports the
  boundary off ([#3152]).

### Removed
- **Flows and workflows are retired; use pipelines.** Creating, changing or
  running a flow, a workflow or a `review-loop` stage now answers 410
  (`FLOW_RETIRED`, `STAGE_KIND_RETIRED`) and points to `/api/pipelines`.
  Flow history stays readable, accepted requests still replay their
  receipts, and stored legacy definitions convert explicitly. The flow
  read tools and routes stay for at least two releases and 30 days
  ([#3181]).

### Fixed
- **Delegatus starts on the SQLite that macOS ships again.** Releases
  1.13.0 to 1.15.0 could not start on macOS because of SQL that the
  system SQLite cannot compile. A schema statement the running SQLite
  cannot compile is no longer treated as a corrupt database, so your
  state is never set aside for it ([#3171]).
- **npm installs ship the complete MCP server and UI assets.** Missing
  agent tools and missing sounds in npm installs are fixed; publication
  now smoke-tests the packed package ([#3168]).
- **Spawned agents always get the Delegatus tools** on the real state
  directory, and a start with no tools fails visibly instead of running
  without them ([#3164]). HTTP MCP no longer answers 503 at thread start
  on an older migrated state ([#3172]). An MCP call cut by its process
  ending is retryable under the same key ([#3126]).
- **Pipelines recover on their own** when a stage's first message was
  fenced as never executed ([#3138]), a recovered stage had no launch
  ([#3213]), a captured agent process is a zombie ([#3211]), a producer
  repair turn failed or its producer is gone ([#3130], [#3186]), a Viewer
  restart cut a publication ([#3190]), or a transient Git probe failed at
  launch ([#3110]).
- **Stage publication accepts legitimate work**: every commit an attempt
  made in its worktree, including merge commits and commits made just
  before an out-of-memory kill ([#3156]); a successor lane that merged
  current main ([#3184]); a PR branch whose tip is an ancestor of the lane
  base ([#3137]). A PR body refresh no longer fails on repositories with
  classic projects ([#3221]).
- **The seat tick accounts for every spawned child** again, so finished
  children no longer show as unplaced ([#3148]). A seat created with a
  project's display name uses its canonical key ([#3189]). A stale scan
  error no longer stops the controller's independent sweeps ([#3165]).
- **Owner relay answers again** after the relay service lost a lease, and
  a stop request no longer stays pending ([#3192]). Relay owner answers
  keep slash commands and plain text; only real file paths and secrets
  are redacted ([#3174]).
- **Telegram refusals name their cause.** A refused media or document send
  reports its real reason (for example a file outside the allowed folders)
  ([#3135]), and a form that finds no Telegram destination says why
  ([#3136]).
- **Self-update removes old releases again** instead of failing on a
  partial process scan ([#3150]). The release build gets CPU admission
  ahead of agent test runs and no longer times out on a fixed 20-minute
  timer; a failed deploy keeps its phase and cause ([#3175]).

### Security
- **Next.js 16.4.1**, the first release that fixes three advisories
  published on 2026-10-22: two critical (GHSA-2464-fhr4-w9xw,
  GHSA-673q-mjm6-r5xr) and one high (GHSA-p3m5-59mp-jv5r) ([#3220]).
- **Every route checks the Host header** against the configured names
  (loopback, the launch hostname, the Tailscale name, the saved public
  address), streams included, so a DNS-rebinding page cannot read
  Delegatus. A first-time public address is set from loopback or a
  configured hostname ([#3169]).
- **Messaging a Claude session you started keeps its permission mode**; it
  is never resumed with permission checks skipped ([#3170]).
- **The Codex memory hook is set per Delegatus launch** and no longer
  written to the shared Codex hooks file; the hook file holds no access
  key, and older global hooks are removed ([#3187]).
- **MCP SDK 1.32.0** with its input-element and request-body limits
  enabled on the HTTP MCP server ([#3149], [#3153]).

### Maintainer notes
- `scripts/gate-slot.sh` moves a sandboxed stage agent's heavy command into
  the 8 GB gate scope again ([#3159]). The pre-push touched-test gate
  finishes at high load: a 60-second test timeout and the largest engine
  test files split ([#3128]). Pre-push and publication reuse a passed
  step's verdict for an identical tree, base and toolchain, and skip
  checks a change cannot affect ([#3203]).
- A launched merger explains the GitHub App setup when the batch principal
  check is refused ([#3182]).
- Test repairs: native Codex runtime timing ([#3147]), the minimum macOS
  SQLite job ([#3183]), harness fixtures ([#3185]), the merge-batch scanner
  fixture ([#3161]), `engine.creation.test.ts` ([#3134]) and
  `parkedPublication.test.ts` ([#3198]).
- Unused board scheme code removed ([#3141], [#3142], [#3144], [#3145],
  [#3146]).
- The landing site shows full autonomy, per-task usage and agent memory
  ([#3176]).
- Design and research documents: role memory layers ([#3180]), moving
  memory and settings to a new installation ([#3195]), proactive mode
  ([#3202]), open-source competitors ([#3206]) and shared role memory
  across installations ([#3216]).
- The 1.15.0 changelog, version and README pictures reached main after
  that release was tagged ([#3132]).

## [1.15.0] — 2026-10-20

### Added
- **The orchestrator is reminded about work that waits.** A task you chose
  that sits in Inbox or Assigned for an hour with no open lane and no
  stated hold is named in the seat's wake with how long it has waited. A
  pause can carry its reason and a condition to resume on: a date, or an
  account's session or weekly usage falling below a percentage
  (`pipeline_action` pause with `reason` and `resumeCondition`). The wake
  names the pause once its condition holds, or 24 hours after an agent
  paused without one; it never resumes a lane by itself, and your own
  pauses stay quiet. Each reminder repeats at most once a day ([#3096]).
- **Relay requests can carry documents of any type.** When the relay
  service offers it, a member can send any document up to 20 MiB (four
  files, 40 MiB in total). The agent receives it under its original file
  name with its reported type and size. Without that offer the existing
  list of accepted types stays in force ([#3127]).
- **Delegatus memory can replace the engines' own memory, through the API
  for now.** `PUT /api/memory/source` with `delegatus` was refused until
  now. It now imports the notes Claude and Codex kept: the curator adopts,
  drops or defers them in batches of up to 40 parts. Once every note the
  engines load at start has been handled, engine memory is off from each
  conversation's next engine start, and the switch becomes final when the
  Claude processes started earlier have retired and their last notes are
  imported. Undoing an import pass reports it as undone, or as partly
  undone with the number of rules kept because they were edited since. The
  Settings row for this switch comes in a later release ([#3101]).

### Changed
- **Searching conversations from an agent answers in time.**
  `list_conversations` with a search query reads a persisted index and
  rereads only the conversations that changed. On a busy install 5 of 11
  searches ran out of the 12-second MCP read budget; on the same local data
  the median answer fell from 3.1 s to 0.15 s ([#3104]).
- **Agent registry writes no longer hold the Viewer.** The remaining
  registry writes made while serving requests wait for their lock
  asynchronously: with the lock held for 180 ms by another process, the
  Viewer was held for about 184 ms before and about 10 ms after ([#3093]).
- **More state lives in the state database.** Push subscriptions and the
  sent-notification history, review-loop and workflow presets, role
  presets, the spawn nesting limit, the root lineage and Telegram reports
  and registrations ([#3098]), then project aliases, crowned and manual
  projects, the worktree map, session titles and the recorded project
  remotes ([#3108]) are stored in `state.sqlite`. Each JSON file is
  imported on first start and a copy is kept; a write commits only its own
  rows, so a crash can no longer leave a file half-written. An earlier
  release that takes over again finds its files written back.
- **Review budgets stay as started.** Converting an older review lane can
  no longer raise the limit of a review gate that already started; the
  refusal suggests a limit that is allowed. A follow-up task such a lane
  recorded opens from its pipeline card ([#3120]).
- **Who sent each Codex message loads reliably.** The conversation view
  asks for those records in small batches and retries a failed batch after
  1.5, 4 and 10 seconds. Records that no retained conversation or queued
  message refers to are removed at most once a day ([#3114]).

### Fixed
- **Reopening a conversation is quick again.** Pages Chrome kept in its
  back/forward cache held their log stream open; a few of them used up the
  browser's six connections and the next page waited up to about 40 s. A
  cached page now lets its stream go and resumes it where it left off when
  you come back ([#3113]).
- **Deploys report what happened.** `deploy_exact_sha` no longer answers
  an admitted deploy as failed when its reply was lost: it says the
  outcome is unknown and points to `deployment_status`. A request for the
  revision already deploying joins that deploy, and the seat that asked is
  woken when it settles ([#3100]). A repeated request returns the
  reconciled deployment id in its first reply, a release hands over once
  even when its release records are missing or stale, and a reviewer whose
  attempt already settled is no longer reported as stalled ([#3111]).
- **Stages recover by themselves.** A stage whose agent never answers its
  first message is stopped after ten minutes and replaced once; if the
  replacement stays silent too, the lane parks naming `retry-stage`
  ([#3107]). A stage replaced after a host loss keeps the commits the lost
  attempt made, and a parked publication accepts a `resolve-decision`
  answer ([#3105]). A launch rereads role memory that changed under it
  instead of parking on «role memory could not be read or filtered»
  ([#3095]).
- **A failed agent launch no longer leaves a spawn queued.** Startup and
  the periodic check settle such launches, including older ones, without
  starting anything again ([#3121]).
- **A stuck message delivery ends once.** Cancelling it and a late
  acknowledgement can no longer both win, nothing is sent twice after a
  restart, and its attention item expires 24 hours after the message was
  admitted ([#3119]).
- **A settled delivery is not retried later.** When a kill or another
  event settles queued delivery work, its delayed automatic retry is
  cancelled. While the queue is backing off after a failed read, such an
  event keeps the retry time already set ([#3122]).
- **The seat digest is due only after a real change.** Notes, details and
  report timestamps on tasks no longer make one due ([#3116]).
- **The warning «pipeline registry unreadable: admission authority is
  unavailable» no longer repeats** for every agent host while the pipeline
  store is briefly busy; startup waits for the store and adopts those
  lanes later. In a reproduction it appeared 70 times on first start and 3
  times on restart before, and never after ([#3124]).

### Maintainer notes
- Pre-push touched-test comparison reaches a verdict within its deadline
  at normal load, and a pipeline publication that changes the pipeline
  engine, `git.ts` or `parkedPublication.test.ts` gets 25 minutes for its
  push, other changes 15 ([#3106], [#3123]).
- Every pull request runs the complete isolated README capture seed and
  checks each picture's frame layout in the required runtime job
  ([#3103]).
- `scripts/release-verify.ts` reads Docker image manifests with
  `docker manifest inspect` when `docker buildx imagetools` is missing
  ([#3109]).
- The served-payload secret check runs against the built production
  server ([#3112]).
- Native Codex CI covers the Codex CLI version installed on this machine
  beside the pinned protocol versions ([#3115]).
- Test repairs: the Claude protocol-failure reap test and the Codex
  «dropped-after» steering test on 0.162.1 and 0.163.0 wait on lifecycle
  events instead of timing ([#3117], [#3118]).
- The 1.14.0 changelog, version and README pictures reached main after
  that release was tagged ([#3102]).

## [1.14.0] — 2026-10-19

### Added
- **Token usage on the Activity page.** Activity gains a **Time | Tokens**
  switch; on a phone **Tokens** joins the Days and Projects switch. The
  Tokens tab shows the total with a dot that says how much is counted, a
  meter of fresh input, cache reads, cache writes and output, a stacked
  column chart and a **Break down by** list (kind, model, role, project,
  member, account) whose rows filter the page; members and accounts are
  offered to the owner only. Optional extras show the cache share of
  input, the reasoning share of output and what the tokens would cost at
  the providers' published API prices; a model without a published price
  reads "—" and stays out of the sum. One range control serves both tabs:
  Today, 7, 30 and 90 days, or two dates up to a year apart. Past 92 days
  the Time chart draws one pair per week, and a one-day range draws hours.
  A range that starts before counting began reads as a lower bound. Tokens
  are read by the existing activity pass, and older history is filled in
  the background ([#3048], [#3026]).
- **Relay answers with rich text and media.** When the relay service
  supports it, an answer can carry Markdown, URL buttons, typed mentions of
  people and an ordered photo carousel, and send photos, documents, audio
  and video from any engine. Files a member sends reach the agent: they
  are streamed into the run's private scratch within file, count and byte
  limits, and images arrive as image input ([#3025], [#3089]).
- **One relay conversation per reply chain.** A reply to an earlier answer
  continues that agent conversation and sends it only the messages it has
  not seen; any other message starts a new conversation. A relay `/compact`
  request now answers that there is nothing to compact, because the
  service does not yet say which conversation a reply belongs to
  ([#3017]).
- **Relay owner runs can use the service's tools.** An owner run discovers
  and calls the tools the relay service advertises through the new
  `relay_service_tools` MCP tool, bound to that request and refused for
  every other conversation. The owner prompt carries a compact tool index
  in place of every tool's full description, which shrank a recorded owner
  prompt from about 53 KB to 16 KB ([#3021]).
- **Messages that reach a busy Claude seat arrive together.** Operator
  messages, form answers, wakes, relays and stage reports that come in
  while a Claude orchestrator is working are handed to it as one message
  when its turn ends, each keeping its own receipt and author
  ([#3012], [#2995]).
- **A way back to the orchestrator from the task columns.** Once the
  orchestrator's head scrolls out of view, a strip **Back to the
  orchestrator** stays at the top of the board's page: scrolling over it
  moves the page up, and a click, Enter or Space returns to the top and
  focuses the composer ([#3033]).
- **The phone's Needs you sheet pulls up to nearly full height.** It opens
  where it did, a drag or flick up expands it under the top bar, and a drag
  down folds it back before it closes ([#3041]).
- **Pipelines in a folder without Git.** Starting a pipeline in a plain
  folder initialises a local repository with one baseline commit and runs
  the lane on a local branch. Home, system and state folders and folders
  inside another repository are refused with the reason; credentials,
  environment files, keys, dependencies, build output and files that look
  secret are left out of the first commit. The project keeps its seat,
  tasks and conversations ([#2962]).
- **The role memory curator has its own settings.** The seat tick panel
  gains a per-project switch, an interval (six hours by default) and the
  curator's status, counts, last conversation and next run. A full scope no
  longer starts a curator run every 30 minutes ([#3034]).
- **Seat tick instructions show who wrote each line.** Every line carries
  its author and write date in the tick panel, a seat's edit keeps your
  lines as you wrote them, and the orchestrator's wake tells your
  instructions apart from its own notes ([#3091]).
- **Every release is also a GitHub Release**, titled with the version and
  carrying that version's changelog section ([#3009]).

### Changed
- **The Viewer stays responsive with many lanes running.** An audit of
  every source of main-thread blocking ([#3053]) was followed by fixes,
  each measured on copies of production-sized state:
  - With 15 and with 30 running lanes the p95 event-loop delay fell from
    about 1.2 s to under 40 ms in a replay ([#3099]).
  - The runtime host's minute maintenance reads only pending effects: 708–
    817 ms per pass before, 2–7 ms after ([#3060]).
  - Curator calls and the role-memory view stopped holding the loop for up
    to 3.8 s ([#3063]); curator admission and agent liveness no longer read
    the whole history, 1.3 s before and 0.4 ms after when warm ([#3032]).
  - The seat check's longest loop interval fell from 751 ms to 67 ms
    ([#3071]), an auto-merge pass from about 100 ms to under 1 ms
    ([#3068]), MCP caller attribution from 31 ms to 0.7 ms ([#3067]), and
    the pipeline revalidation timers from 4.7 ms to 0.14 ms per tick
    ([#3065]).
  - Registry writes wait for their lock asynchronously ([#3069]), and the
    pipeline archive leaves the minute timers ([#3062]).
  - The temporary-file sweep, disk-pressure scans ([#3064]), the
    merged-worktree sweep, which paused the Viewer for up to 6.3 s
    ([#3052]), and release retention ([#3070]) run off the main loop.
  - The linked-board task export no longer freezes the Viewer for about
    18 s every five minutes ([#3014]), and privacy filtering of stage
    launches and bridge reports no longer pauses it for 4 to 19 s
    ([#3036]).
  - Receipt reads use index seeks: page rendering read 638 MB per cycle
    before and 37 KB after ([#3013]), and a liveness lookup takes 0.4 ms in
    place of 37 ms ([#3043]). Runtime-host journal appends delete only the
    checkpoints they retire ([#3045]).
  - Typing in a composer stays within one frame: the median key took 48 ms
    and now takes 16 ms. The attention ring turns on the compositor and
    pauses while you type ([#3040]).
  - One refused state lock no longer turns into about a thousand log
    lines; a controller request has one 45-second deadline and answers 503
    when it runs out ([#3016]).
- **Agent MCP servers send writes through the Viewer too.** The MCP server
  each agent runs forwards every call to the Viewer with the caller's
  identity, opens no state database and exits with its agent ([#2930]).
- **Shorter MCP answers.** Hash ids show their first eight characters, and
  any prefix of seven or more that names one record is accepted
  ([#2985]). Page cursors are 22-character handles that expire after five
  minutes or a restart, and an expired one restarts from the first page
  ([#3090]). Codex receives each result once instead of twice, which
  halved a sample result in its input; Claude Code already received one
  copy and its input is unchanged ([#3022]).
  `search_memory` finds active role rules by their exact ids, and a rule
  rewrite with a wrong id suggests the nearby ones ([#3097]).
- **Managed updates no longer fail on slow timings alone.** Durations over
  the performance budget are reported as warnings; failed operations,
  missing evidence and lost state still block promotion ([#3058]).
- **The terminal is quieter on a fresh install.** Progress and worker
  lines move behind `DELEGATUS_DEBUG=1`, and the duplicate install ping
  notice is gone ([#3056]). Loop-gap and performance-summary lines stay
  visible in terminals and service journals without debug mode ([#3057]).
- **The service log names what holds the main thread.** For 30 minutes
  after each deploy a sampling profiler attaches the JavaScript stack to
  every gap of two seconds or more; `loop-profiler.json` with
  `{"enabled": false}` turns it off, and the window can be set from 30 to
  120 minutes. Gap and hold lines carry operation labels, the process id
  and role, and the serving revision ([#3046], [#3049], [#3051], [#3059],
  [#3061], [#3013]).
- **Automatic releases.** Capture no longer requires `tesseract`
  ([#3075]), and a release no longer waits forever on a check that runs
  only on pull requests: it reads that check from the merged pull request
  ([#3044]).
- **Stages.** A stage agent edits and commits only in its stage worktree,
  and a stage that already published a clean merge of main is adopted
  ([#3083]). Builder reports name files by repository-relative path
  ([#3020]). A passed stage whose pull request text fails the privacy check
  is told which class failed and asked to rewrite its summary, up to twice
  ([#3035]). A launch refused for an artifact outside the Git work tree
  names the resolved work tree and any `core.worktree` setting ([#3018]).
- **Cards that ask nothing leave the board.** Curator runs make no board
  cards and old «Role memory curation» cards are retired ([#3030]); a
  revived seat makes no recovery card, and old ones close at startup
  ([#3080]). Tasks whose lanes all finished leave In progress, unfinished
  ones without a live lane return to Inbox, and questions from finished
  conversations expire ([#3086]).

### Fixed
- **A decision form keeps what you typed.** A refused save, a reload, a
  replaced review window or a folded card brings back your choices and
  your words; a saved answer clears the draft. Up to 20 drafts are kept for
  30 days in this browser ([#3028]).
- **A decided form answer is delivered or settled.** An answer stuck at
  "delivery not confirmed" goes to the current seat or settles when the
  seat already confirmed it, and **Send again** explains why it cannot
  send ([#3023]). An answer to a form from Telegram is always recorded and
  acknowledged, also from the owner of a Telegram pairing without a team
  sign-in ([#3011]).
- **Done panel thumbnails stay viewable.** Frames of a finished outcome are
  copied into Delegatus state within a bounded budget; a frame that could
  not be kept reads "Frames were not retained" ([#3042]).
- **The full-screen agent conversation opens its menus on top.** The model
  selector and file previews drew behind the window ([#3024]).
- **The install ping works from npm installs again.** Packaged installs
  sent nothing since 1.10.0; the payload is unchanged ([#3055]).
- **A fresh install starts without SQLite errors** on every start
  ([#3056]).
- **Seats wake when they should, and only then.** A seat cut off by a
  deploy is woken again and receives one catch-up of what it missed
  ([#3038]). A live, idle seat is no longer marked unreachable ([#3050]),
  and a host retirement elsewhere on the machine no longer wakes idle
  seats ([#3076]).
- **A Codex seat's context use counts cached tokens once.** It read about
  twice the real use and could recommend rotation early ([#3079]).
- **Merging and stage publication recover by themselves.** Every completed
  lane that may merge gets its merge record ([#3039]). A merge refresh
  moves the merge on when it completes, a refresh stuck in "refreshing"
  can be retried, and successor lanes refresh from the pull request's base
  ([#3092]). A successor lane on an open pull request's branch finds that
  pull request ([#3047]), and publication rereads a lagging pull request
  head for up to 30 seconds before it parks ([#3081]). Waiting in the CPU
  queue no longer uses up a publication's check budget ([#3015]).
- **The state database repairs missing indexes on open**, the pipeline
  controller queue included ([#3085], [#3027]).
- **A linked board skips one malformed task row** instead of rejecting the
  whole page ([#3029]).
- **Startup stops retrying threads whose rollout is gone**, which it did
  every 15 minutes ([#3082]).
- **The agent Git hook no longer calls itself** when `core.hooksPath`
  points at it ([#3078]).

## [1.13.0] — 2026-10-17

### Added
- **One worker limit for the whole machine, and a limit per project when
  you want one.** **Workers per project** under **Settings** in the ⋯ menu
  sets how many workers each project's orchestrator keeps running at once,
  from 1 to 64; it starts at 3. The orchestrator's header shows
  "workers 2 / 5" with the running count from the same counter the header
  and Settings use, and a click on it gives that project its own limit or
  resets it to the machine default; on a phone the same row is in the
  orchestrator sheet. Above the limit the caption turns into a warning. A
  running orchestrator reads the current value on its next wake, so a
  change needs no rotation. Agents read and change both levels through
  `role_presets`, an agent's change needs a reason, and every change is
  recorded with who made it, from what value and why. The limit guides the
  orchestrator and refuses no launch. The orchestrator's launch-only
  **Maximum workers** parameter is retired ([#2784]).
- **Voice Delegatus remembers earlier calls.** When a call ends, every five
  minutes of new speech during a long call, and after a restart, Claude
  Haiku 5.5 on one of your Claude subscription accounts writes a short
  summary of what you asked, what was done, what was decided and what is
  still open. A new call starts with up to five summaries from the last
  seven days. The summaries stay on this install, outside agent memory and
  transcript search, and the part of a call after a private group-history
  read is left out. The voice settings list the notes with **Forget** and
  **Forget all**, and a switch turns remembering off; it is on once Voice
  Delegatus is on, and the conversation text goes to Claude for the
  summary. Delegatus keeps at most 50 closed calls from the last 30 days
  ([#2810]).
- **A prototype review says whether it reached Telegram, and can be sent
  again.** Publishing a round now waits for the Telegram post and records
  it. A round too large for one Telegram message goes as a compact
  preview with a link to the full review. A failed or unconfirmed post
  shows its reason on the review, for example that the pairing is paused
  or that Telegram did not confirm arrival, and it reaches the
  orchestrator on its next wake. **Send to Telegram again** sits in the
  review's actions and in the decision form, older rounds included, and
  agents have `resend_prototype_review_telegram` for the same ([#2809]).
- **Every API key in one page: Settings → Keys.** The page lists the
  OpenRouter, OpenAI, ElevenLabs, Soniox and Fish Audio keys and the
  Telegram bot token, on the desktop ⋯ panel and in the phone menu sheet,
  and replaces the single OpenRouter key row. Each row shows a status dot
  and the masked tail, and says whether the key is saved here, set by an
  environment variable (read-only) or missing. The copy icon puts a value
  on the clipboard without showing it, **Copy masked** copies the masked
  form, **Copy all keys** exports one `NAME=value` line per set key, and
  **Import keys** shows the pasted lines masked with a preview of what is
  new, replaced, the same or skipped, and writes nothing until you apply
  it. Showing, copying, exporting and importing work only for the owner on
  the Viewer's own page; an agent or any other caller gets no value.
  Memory, the setup guide and the voice dialog link to the page instead of
  holding key fields of their own ([#2979]).
- **Full autonomy for a project's orchestrator, for a limited time.** The
  seat tick settings gain a per-project full-autonomy switch. It runs for
  eight hours by default, can be extended or left without an end, and the
  orchestrator can shorten or end it. While it is on the orchestrator
  decides on its own, keeps work moving and looks for new work, its wakes
  are on, and each decision is recorded with how to undo it; what is
  forbidden to the orchestrator stays forbidden. When the period ends it
  files one report in Done and the seat's chat shows the same text. The
  tick chip in the header and on the phone shows the end time with an
  animated border (a static outline with reduced motion). An automatic
  release asks no publication question during an episode; its other
  settings and safety checks apply as before ([#2917]).
- **Read aloud with Fish Audio, and a voice for each provider.** The
  read-aloud menu on messages and conversations gains Fish Audio with two
  models: S2.1 Pro Free, the default, and S2.1 Pro, a paid choice you make
  yourself. The free model refuses after 30 November 2026 and on a
  provider rejection, and Delegatus never switches to paid synthesis on
  its own. The menu says that Fish Audio may use free requests to improve
  its models and that paid synthesis is billed per byte. A **Voice** group
  lists the provider's voices, account voices included, or takes a voice
  id; the provider and each provider's voice are saved. ElevenLabs reads
  with streamed audio through the same player, and its word highlighting
  follows the audio length ([#2842], [#2893]).
- **Set a decision question aside.** In the review window and on the
  Decisions card you can skip a single question that is already decided or
  no longer matters. The saved round records each skipped question, and
  the asking agent is told not to ask it again. A linked install needs
  this release to sync a round that has skipped questions; an older one
  keeps syncing the rest of the board ([#2865]).
- **Decision questions reach Telegram as polls.** A decision form posts
  each question as a native Telegram poll under its media post. Options
  keep their order and letters, recommended answers are marked, and a
  question that allows several answers is a multiple-answer poll. Votes
  are advisory: your text reply to the form or to any poll records the
  decision, and a reply that names conflicting choices asks for
  clarification once. A text reply to a prototype round can now carry your
  own words: a recommended answer with a reservation keeps its options and
  sends the open point to the asking seat, a custom or mixed reply is
  saved in full (up to 20,000 characters), and the acknowledgement says
  what was recorded ([#2940], [#2848]).
- **Messages from the Delegatus bot reach a paired Celestia's history.**
  What Delegatus sends through its own Telegram bot into a chat served by
  a paired Celestia install now enters that chat's Celestia history, so
  its AI sees these messages and a person's reply to one keeps its parent.
  The install that owns the pairing publishes the message, also when
  another linked install sent it. A failed publication is retried within a
  bounded window, shows its reason and never blocks the send ([#3002]).
- **Agent memory records what each start loaded, and keeps new lessons
  until they are curated.** Every engine start records the rules and the
  engine memory files it loaded, in a bounded archive outside any
  checkout. While a scope is over its budget, a lesson no curator pass has
  seen yet is no longer dropped, and a scope above 90% starts a pass early
  ([#3001]).
- **Pipelines run in a project without a Git remote.** A pipeline created
  without a delivery remote commits accepted changes on a local lane
  branch and reviews that local head; a lane left stuck in committing
  moves on at its next tick. `pipeline_action set-delivery-remote` adopts
  a remote later, and `create_pipeline` reports whether the lane
  publishes. Builders are told when commits stay local ([#2873]).
- **A guide for operators.** `docs/guide/` takes you from installation to
  your first pipeline and has a page for each feature. The README is
  shorter and links to it ([#2836], [#2844]).

### Changed
- **The relay holds a busy request for up to two minutes.** When the
  target is busy, its chat is busy or Delegatus is waiting to update, an
  answer request is acknowledged and waits within one fixed budget of 120
  seconds from the request's start, sending the service the `queued` step
  when the service shows steps. It is answered as soon as room opens. A
  request still waiting ten seconds before its deadline is declined as
  busy; member quotas and accounts with no capacity answer at once. The
  service must accept the longer claim window before it relies on it, and
  it shows the queued step once it knows that step ([#2822]).
- **Automatic updates hold new launches for at most ten minutes.** Only
  turns and stages verified as live keep an update waiting; a host gone or
  stalled for ten minutes no longer counts, while a long tool or a running
  check keeps its turn protected. After two minutes without new starts an
  update applies as soon as the live work finishes. When the hold runs out,
  launches reopen for ten minutes before the next try, and the Update
  dialog and `auto_updates` say why and when it retries ([#2815]).
- **Orchestrator tools find a project by any of its names while scans
  run.** A project can be named by its key, its display name or its
  repository's folder name, in any letter case. A name that fits more than
  one project is refused at once with the candidates, and an unknown one
  with the closest matches, before anything is sent. Only projects with an
  orchestrator resolve. A project is no longer recovered from an old
  worktree path, which could send a request to the wrong orchestrator
  ([#2821]).
- **Less memory and fewer freezes on an install with a long history.**
  - The Viewer releases registry views it no longer needs and closes a
    database reader that failed to open; in a reproduction over 30,000
    history rows its peak memory fell from about 1.5 GB to about 600 MB
    ([#2816]).
  - The MCP server each agent runs passes its large reads (pipelines,
    prototypes, activity, transcript search, lifecycle events) to the
    Viewer and keeps no copy; its peak memory in a replay fell from about
    380 MB to about 110 MB. Those reads need the Viewer running ([#2814]).
  - The Overview board reuses what did not change when the list of
    conversations updates: on a catalog of 194 projects each update took
    up to half a second of the browser's time and now takes about 30 ms
    ([#2813]).
  - Startup no longer re-reads every finished agent and every pipeline's
    history to recover owners, and skips the identity migration it already
    finished, so a promoted release is not held past its startup deadline
    ([#2831], [#2828]).
- **Every question for you is a decision form.** The orchestrator's
  standing instructions (mandate v57) route any question, any proposal
  beyond your literal request, the permission to file a bug report and
  suggested issues through a decision form. Chat and reports only point to
  the form. Seats on earlier versions receive the new wording. The
  reply-draft pills are gone (see Removed) ([#2944], [#2945], [#2966]).
- **The rotation dialog shows the mandate as one line.** A changed mandate
  reads "Mandate v54 → v55 · lines: +2 −6" and a click shows a diff
  against the incumbent's text, with the text box below it. An unchanged
  mandate reads "Mandate unchanged" with an edit link, and the keep and
  restore buttons stay where they were ([#2946]).
- **Agent role prompts share one set of general working rules.** Builders,
  reviewers, verifiers, architects, mergers and the other roles end with
  the same project-neutral rules; procedures that belong to one repository
  come from that repository's own instruction files. A merger without a
  named batch procedure squashes the exact reviewed head. A stage in
  another project is told to use the test command from that project's
  instructions or package scripts, and to run checks one at a time when
  the shared gate tooling is missing ([#2937], [#2863]).
- **Dark theme controls use one solid-accent style.** The hint bubble,
  **Send**, the speak button, the "new messages" button, composer icon
  buttons, board and pipeline hover fills and focus rings read with real
  contrast, and role avatars lose their pale outline. The light theme is
  unchanged ([#2961], [#2965], [#2980]).
- **Actions show their result when you press.** The request goes out in
  the background, and a refusal puts the control back in its earlier state
  with the error where you pressed. About 45 actions moved to this: voice
  proposals, feed answers, permissions, attention answers, board cards,
  lane controls, decisions and the review window, renaming, settings rows,
  and account, team and relay rows ([#2983], [#2998]).
- **Open an agent straight from a task card, and drag cards more
  smoothly.** On a closed card each stage pill that has a conversation
  opens that agent; on a phone a tap near a pill does the same and any
  other tap opens the task. Dragging a card on a live board does less work
  ([#2960]).
- **The stage chain draws each fix under the gate it fails from.** A fix
  stage shows as a branch under its review or visual gate with a link
  back, in place of "branch: Fix" chips at the end of the chain ([#2990]).
- **Voice Delegatus reads whole orchestrator replies.** It could fetch
  only 320-byte excerpts, so asking for the rest ran out of tool rounds.
  It now reads whole recent replies by handle or by time, lists the
  orchestrator's actions and their outcomes, and shows a reply in the
  companion card and transcript panel. On a phone **Conversation** in the
  head's menu opens the same transcript. Project names follow the
  interface, with the project in view and the designated orchestrator
  preferred ([#2941], [#2845]).
- **Voice Delegatus writes the task in your interface language.** When you
  ask it to send project work, it writes one self-contained task in its
  own words, in your interface language unless you asked for another, with
  the action, purpose, expected result and needed context. A task can be
  up to 4,000 characters ([#2880]).
- **Voice calls keep private group history out of delegations.** A group
  history read blocks task creation for the delegation that read it; later
  delegations get filtered context and can send again. Every unsuccessful
  delegation says that nothing was sent, and when no send succeeded the
  server replaces the backend's answer with the failure explanation
  ([#2986]).
- **Dictation recognizes Ukrainian, Russian and English only.** Russian or
  Ukrainian speech was sometimes transcribed as Belarusian. Every
  dictation provider now gets the same three languages, and text returned
  in another language keeps its words with the preferred language tag
  ([#2884]).
- **Memory profiles are written by Claude Opus 5.5.** A profile falls back
  once to Haiku 5.5 when the Opus request cannot be made, each stored part
  records its model, the profile footer shows it, and an explicit refresh
  retries the fallback parts on Opus ([#2850]). Memory curation starts
  only while the designated seat is live and has received a wake within
  two intervals ([#2835]).
- **Codex accounts with paid credits stop at 99% used.** The default
  threshold can be changed with
  `DELEGATUS_CODEX_CREDIT_GUARD_USED_PERCENT`. The guard records each
  interrupted turn before it ends the host. Pipeline stages keep their
  checkout, input, role and retry state and continue on an allowed
  account; a conversation or orchestrator keeps one continuation, and a
  verified reset resumes the original. Your newer messages, stops and a
  seat rotation take priority over automatic recovery ([#2921]).
- **Codex approvals and questions survive a restart.** After the runtime
  host or the Viewer restarts, a pending approval keeps its identity, an
  answer is never sent twice, and an unavailable callback or an
  unconfirmed answer is shown as such ([#2922]).
- **Codex CLI 0.163.0 is supported.** An executable with no pinned schema
  of its own is handled without parking every Codex lane ([#2987]).
- **Orchestrator messages follow the current seat.** A message accepted
  for an orchestrator whose seat was revoked used to stay queued and reach
  its engine later. Direct sends to a revoked conversation now refuse with
  the current seat, project-addressed relays follow the current seat, and
  rotation withdraws unexecuted work. Other messages move to the new seat
  with a short timestamped note ([#2981]).
- **The relay lets the owner agent interpret each request.** Owner relay
  messages start the owner agent even when there is no reply target to
  resolve. The keyword intent classifier and the canned clarification
  replies are gone, and the agent asks a question when its context is not
  enough ([#2839]).
- **Updates are checked and cleaned up more carefully.** A managed update
  no longer spends its adoption window on old launch history, can roll
  back while the Viewer is busy, and no longer offers an older failed
  target after a newer deployment succeeded ([#2943]). It judges a
  candidate by the tool catalog the candidate declares, so removing a tool
  no longer blocks an update ([#2959]). A checkout deploy retries its
  readiness check within one deadline and keeps the candidate's startup
  output and phases after a rollback ([#2999]). Removal of scratch
  folders, merged worktrees and old self-update releases first checks for
  recent writes and use, and keeps the releases in use, those of the last
  24 hours and the newest three older ones ([#2901]).
- **Auto-merge waits for a human change request.** A reviewer's
  outstanding request for changes blocks merging in every merge state,
  with its own reason on the lane. Comments and re-requests keep it, and
  that reviewer's approval or dismissal clears it. Bot accounts are
  ignored ([#2868]).
- **The Viewer stays responsive under load.** Measured on retained
  histories and production-sized copies:
  - A restart serves saved board data first: the first board answer
    arrived after about 15 s before and after 10–13 ms now, while the
    board refines in the background ([#2919]).
  - Board polling sends compact nested deltas: an update of a large board
    went from 33.5 MB to 29 KB (6.8 MB to 5.7 KB compressed) ([#2911]).
  - Pipeline caches hold less: median memory fell from 2,264 MiB to 1,232
    MiB and the collected heap from 1,177 MiB to 511 MiB in a replay
    ([#2923]).
  - The pipelines controller reads only what changed and does bounded work
    per tick; its CPU per tick fell from 31 ms to 13 ms in a replay with
    30 open lanes, and evidence reads no longer hold the state lock
    ([#3000], [#2942], [#2877], [#2840]).
  - A stage's Git ownership check no longer clones the pipeline history
    every 50 ms: main-thread CPU during a Git wait fell from 99% to 8%
    ([#2933]).
  - Waits on the state database yield to the event loop; a lock fight
    could stall the Viewer for 30 seconds ([#2916], [#2953]).
  - Quarantined startup rows: a stuck structured-host row retries with
    backoff and then parks with one task for the seat, so startup
    completes once; first-hour full passes fell from 17 to 1 ([#2970]).
  - Registry, receipt, identity, feed and runtime reads use indexes and
    narrow projections in place of full-history scans; the runtime-host
    connection pool reuses sockets ([#2841], [#2854], [#2856], [#2858],
    [#2892], [#2915], [#2958], [#2963], [#2989], [#3004]).
  - Older Codex history pages decode once instead of re-parsing the whole
    feed, and the project dashboard stays under 50 ms per derivation while
    a conversation streams ([#2924], [#2932]).
  - Sending a message to a Codex agent starts the manager lookup in
    parallel with the bridge drain ([#2907]).
  - The service log gains more detail for unexplained stalls: `[viewer
    loop-gap]` lines carry heap deltas and GC availability, SQLite reads
    and decoded JSON are attributed, a stall watchdog records which
    labelled phase was open, and the Linux read-attribution sampler keeps
    running across owner changes ([#2905], [#2984], [#2994], [#3003],
    [#3005]).

### Removed
- **Reply-draft pills and `suggest_replies`.** The pills under the
  orchestrator's latest message, the floating row above the composer and
  the phone chips are gone, together with the `suggest_replies` tool,
  because a pill loses the context of the question. The issue-report
  approval is a decision form ([#2945]).

### Fixed
- **The Viewer no longer stalls for twenty seconds at startup with many
  pipelines.** Repeated reads of pipeline evidence blocked the web server
  while stages resumed, and the page, the board and agent tools waited.
  Startup now prepares that read once in short slices, and the board's
  data loads in tens of milliseconds under the same load. The service log
  names a timer more than 500 ms late (`[viewer loop-gap]`) and a pipelines
  lock held more than a second (`[state lease-hold]`) ([#2823]).
- **A damaged old transcript no longer stops new sessions from
  appearing.** One unreadable line in an unchanged historical transcript
  made every refresh of the conversation list fail, so new agents and
  their callers were found late. The damaged lines are kept as unknown and
  the refresh completes ([#2825]).
- **The CPU queue cannot be held by a stage nobody runs.** A ticket left
  behind by a stopped process held the head of the machine's CPU queue for
  1 h 45 min while the machine was idle. A stage ticket nobody has checked
  for a minute now lets the next one pass, keeping its place for when it
  returns, and is removed after a day. A queue that admitted nothing past
  its bound says so on the card: "CPU queue is stalled · 7th · nothing
  started for 62 min". A Delegatus run on its own state directory, such as
  a test or a capture, keeps its own queue ([#2818]).
- **A message to another project's orchestrator by its name arrives.**
  Agents addressing a seat by the project's display name were refused with
  `scan_incomplete` for as long as other agents kept starting. A seat that
  is designated is now found from its records without waiting for a scan
  ([#2817]).
- **Launches and messages no longer wait behind account work.** Signing in,
  removing an account, binding accounts to projects and switching accounts
  prepare their files and processes before they take the shared account
  lock, and a launch, a resume or a send waits for a busy registry outside
  that lock ([#2819]).
- **The relay picks up new service features without the owner tools
  switch.** Delegatus refreshes the service's features every five minutes
  and after a refusal names an unknown one, and acknowledges a request as
  soon as it claims it, before it chooses an account or starts an agent.
  A request could otherwise be dropped as unacknowledged while an agent was
  starting. A cancelled owner launch that failed and left nothing running
  is settled after a minute, which frees the target slot it held
  ([#2811]).
- **An update is not refused while the agent tool catalog warms up.** The
  deployment check of a new release waits up to 60 seconds for its first
  catalog read, so a release with a cold catalog is promoted once the read
  completes; a catalog that never completes still blocks it ([#2826]).
- **A message sent to a busy Claude agent arrives as its next message.** A
  send while a Claude agent ran a tool carried an interrupt, so the model
  received the text after the tool use was rejected with an instruction to
  stop and wait. Such a send now queues behind the running turn on Claude
  ([#2939]).
- **A dead launch no longer shows as working.** A retained launch whose
  host died kept the Working status on task cards and conversation views.
  Launches that never started are settled once their pipeline closes, and
  task tiles and the agent window show the quiet status words ([#2837]).
- **Task columns and the orchestrator's chat scroll on their own.**
  Scrolling to the end of a column or of the seat's conversation used to
  carry the whole page along. Both panels now contain their vertical
  overscroll; the page scrolls from its own scrollbar and from the column
  and seat heads ([#2847]).
- **Closing a lane works while the runtime host is down.** Closing tries
  to cancel the lane's provider continuation, still saves the lane as
  closed when the host refuses, and retries the cancellation until it
  settles. Pausing a lane still needs the cancellation and names the step
  to repair ([#2833]).
- **Stage pushes and pull requests settle correctly.** A stage that merged
  newer main into its checkout was refused its own commits, and a passed
  lane could finish review without a pull request. Imported base history
  is now verified against the delivery remote, and the pull request is
  found or created before the lane advances ([#2964]). A stage's own
  pushed commit from a detached checkout is adopted before review, and a
  parked lane's revision stays stable between reads ([#2955]).
- **Stage publication recovers by itself.** After a push refused by a
  failing pre-push check, the seat can start a fresh attempt of the stage
  on the current head, and the refusal output reaches it. A repair that
  the stage's own producer commits after acceptance moves to review when
  the attempt receipts prove it, and an attempt that replaces one whose
  host was lost, for example in a deploy restart, inherits its proven
  commits ([#3006]).
- **Stage and launch failures recover without hands.** A stage that parked
  during launch admission or a replay before its host started retries
  within a bounded budget ([#2954]). A parallel question whose first
  message was held after task-store contention is delivered, and a failed
  ask stays with a Retry button ([#2951]). An account switch that left a
  dead or usage-limited stage in needs-decision moves to one fresh attempt
  on the selected runtime with the same checkout and branch ([#2914]). A
  cross-account switch into a directory with unsafe permissions is refused
  before the running stage is interrupted ([#2935]). A stage override is
  checked against the account the request leaves on the stage ([#2913]).
- **A restart no longer cuts a seat's turn or loses answers.** The open
  seat turn is recorded before orphaned hosts are reaped, queued
  follow-ups discharge it only on delivery, and ready hosts keep
  delivering while others stay deferred ([#2952]). A saved Telegram answer
  is delivered to the seat and its task stays open ([#2957]). A wake that
  was recovering after a deploy no longer drops its claim or sends twice;
  one such delay lasted 4.5 hours ([#2906]).
- **An orphaned Claude agent no longer gets a second process beside it.**
  A host row marked dead over a live Claude process let boot adoption and
  resume start a second engine with `--resume` in the same worktree. A
  dead row is now checked for a live recorded process before any successor
  starts, and the reason a host ended is named ([#2869]).
- **An accepted launch that is lost before its first rollout is
  reported.** It records a failed receipt, a notice and a `spawn_failed`
  lifecycle event for the launching seat's next wake; a task admitted from
  Inbox returns there ([#2870]). A days-old failed launch is no longer
  announced as a fresh loss ([#2931]). A failed launch clears by the
  target it shows ([#2864]).
- **A lane closed by the batch merger finishes its task.** The watcher
  verifies the merged batch against the current base, and lanes whose
  completed work needs no pull request skip merge admission ([#2910]).
- **A host waiting for a missing transcript can be stopped.** Its stop
  used to wait with ordinary queued work. An explicit stop now goes
  through and cancels pending reconfigures ([#2992]).
- **The runtime host survives a restart inside a release fence.** It
  exited with code 1 when a flow event was at the head of its queue, and
  stable-listener consumers could stay fenced for a different Viewer port.
  Fenced writes defer on every consumer port and the host ignores the
  image's Viewer port ([#2878], [#2871]).
- **Automatic orchestrator rotation launches its successor.** It failed
  outside a request scope and recorded a failed intent ([#2969]).
- **Telegram reports keep their decisions.** A report with two or three
  decision items could lose every section when escaping pushed it over
  4,096 characters; a failed delivery keeps a bounded reason ([#2912]). A
  group-history failure is named by cause (deadline, stalled Viewer, DNS,
  connection, TLS, status, size or malformed body) in the answer and in
  one journal line ([#2978]). Confirmed sends keep their history
  publication across a restart, and a short unthreaded answer follows the
  outstanding question ([#2947]). A large prototype review whose
  publication outlived the tool's wait returns its review id, and a retry
  with the same key finds it ([#2936]).
- **Every stage launch no longer fails on stored lessons.** A launch was
  refused with "regular expression too large" when a project had over a
  thousand stored rules. The matcher is now split into bounded chunks and
  cached ([#2849]).
- **Launch settings reach children.** A CLI start with `-p` gives the
  runtime host and Viewer children that control port; agent MCP servers
  resolve their credentials after environment overrides, and a missing
  credential returns setup guidance. A spawn replay whose prompt differs
  only by surrounding whitespace finds its original launch ([#2898]).
- **MCP reads work against an older state database.** An agent's MCP read
  no longer touches the pipeline controller index while the Viewer owns
  its migration, and controller Git hooks fall back to `/tmp` when
  `/var/tmp` is read-only ([#2899]). A quota write that hit a busy
  database during account migration no longer ends in an unhandled
  rejection ([#2900]).
- **A delivery wake is not lost.** A wake that arrives while an older
  delivery pass runs, or after a listing went into backoff, now moves the
  admitted send on ([#2989]).
- **The landing demo's sounds load.** The demo asks for its audio cues
  when a visitor first interacts, and the landing build did not include
  them, so each request answered 404 and filled the browser console with
  errors. The build now copies the cue files, and it fails when a file the
  product names is missing ([#2950]).

### Security
- An external native Claude session needs your approval before Delegatus
  attributes its changes or returns a receipt for its original key. The
  first eligible call opens a request among the decisions; approval
  requires a live Telegram sign-in of the paired owner or an authorized
  reply through the owner relay, and fails closed otherwise. The approval
  binds one process, session and transcript generation, and a restart,
  resume, clear or fork needs a new one. Each tool call carries single-use
  proof from a synchronous hook ([#2902]).

### Maintainer notes
- The pre-push hook runs the privacy check and the isolated checks at the
  same time; both must pass, and a refusal or timeout of either stops the
  other. Touched tests run on the branch first, up to three files at once,
  and only failing files are compared with `origin/main`. A small
  pre-commit lint needs no CPU admission. The runtime gate runs on every
  pull request as `runtime-gate`, and locally when `Dockerfile`,
  `src/runtime-host/**` or `bin/**` changes. The engine and seat
  controller test suites are split into smaller files ([#2806]).
- `scripts/cpu-admission.ts` keeps using the machine queue from any
  environment, while an instance on another state directory uses
  `<state>/cpu-gate/admission.sqlite` unless `LLV_GATE_LOCK_DIR` is set
  ([#2818]).
- The full type check runs on pull requests and on main, and CONTRIBUTING
  names `runtime-gate` among main's three required checks ([#2851],
  [#2832]). Tests no longer overwrite the shared Git hooks that agent
  launches inherit, and the pipeline and state-ownership suites run
  isolated from machine state ([#2956], [#2977]).

## [1.12.0] — 2026-10-13

### Added
- **Finished work waits in Done until you accept it.** **Needs you** has a
  **Done** section on the desktop panel and in the phone sheet. It lists
  what finished in the last seven days: pull requests that landed, the
  members of a merge batch included, lanes that finished without a pull
  request, tasks closed with no lane, Delegatus deploys, incidents and
  publications the orchestrator reported, and account limits that ran out
  with the time they came back. Visible changes come first, each with its
  frame as a thumbnail that opens the image viewer; technical fixes and
  work without a pull request fold into groups that one button accepts.
  **Accept** takes an item off the count and **Undo** brings it back, and
  an accepted item never returns when its event repeats. The header
  counter, the panel title, the tab title and the phone badge count
  decisions plus unaccepted Done items ([#2744]).
- **Every decision the orchestrator needs is a form in one column.** The
  column beside the orchestrator's chat has two tabs, **Decisions** and
  **Reports**, and opens on Decisions while anything waits. One form is
  open with the recommended answers preselected, so one click and the
  answer button settle it; the others are folded rows, and a prototype
  round shows its numbered first frames. An answered form leaves the column
  at once. The orchestrator can now ask without a task, with one to seven
  questions. On a narrow window one line under the header, "N waiting for a
  decision", opens the column, and on a phone it opens a sheet with both
  tabs. An orchestrator can no longer stop its turn on an engine's own
  question prompt: Delegatus refuses that prompt for the seat on Claude and
  on Codex, and its standing instructions require a form with a
  recommendation for each question. Agents other than the seat keep their
  question tools ([#2758], [#2788]).
- **Reject every prototype variant and say what to redo.** A prototype
  review has **None fits** in the row of choices. It asks you to write or
  dictate the corrections, and **Reject and redo** sends the orchestrator
  an explicit rejection that asks for a new round. All the frames of a
  round now show as captioned square tiles in a grid that scrolls down,
  five, three or two columns by window width, and a tile opens the enlarged
  viewer. An agent can publish variants only after the lane's visual critic
  passed, or after a fix that followed the critic's findings. A linked
  install must also run 1.12.0 to receive a rejected round: an older one
  refuses the task update that carries the rejection and keeps syncing
  rounds where a variant was chosen. Update the linked install before you
  reject a round on a shared project ([#2798]).
- **Prototype reviews can reach you in Telegram.** With a Celestia clone
  paired, a published prototype round goes to the paired owner's private
  chat as one message: a carousel per variant, the descriptions, the
  questions with their recommendations, and buttons that copy an answer. A
  copied answer or a reply that names a waiting review records the same
  decision the web review records, and no agent starts for it. Nothing is
  sent when the pairing is missing or paused or its first target is not
  configured, and the relay card says why. The Telegram side works once the
  service accepts publications ([#2751]).
- **Voice Delegatus can run on your Codex subscription.** The voice
  settings choose how a call talks: **Through the API (with a key)**, the
  default for existing and new installs, or **Codex V3 (subscription)**.
  The key field, the monthly cap and the month's dollars show only under
  the API; under Codex nothing asks for a key and a call starts with none.
  A Codex call runs on a managed Codex account with room and shows its
  length and the plan's usage window in place of dollars. When the account
  reaches its limit mid-call, the voice says so once and the call ends, and
  a start refused at the limit names the reset time. On Codex the voice
  reads the board, sends work to the orchestrator, speaks its reports in
  order, switches project and hangs up when you ask
  ([#2692], [#2706], [#2746], [#2767]).
- **Voice Delegatus on the phone.** With voice switched on, the phone shows
  a small voice head above the composer with one two-line bubble, and a
  call continues while you move between projects, orchestrators and agents.
  **Hide** removes the head and ends a live call, so the microphone is
  never on without a sign of it on screen. **Show voice** in the ⋯ menu,
  above Settings, brings the head back. Showing the head starts no call;
  only **Talk** does ([#2797]).
- **The voice finds prototype reviews and compares their pictures.** Voice
  Delegatus lists the reviews that wait in the selected project, searches
  round titles, variants and questions, reads one round, and compares up to
  three stored pictures by variant, view, width and language. When a read
  comes back empty or a frame is missing, it says so. Decisions still go
  through the review form ([#2796]).
- **Each role has its own Delegatus.** Answers in the feed, cards from
  another agent and conversation headers show Delegatus in the costume of
  the agent's role: builder, reviewer, orchestrator and the rest. An agent
  with no role wears black sunglasses and a tuxedo. The engine keeps its
  glyph and name beside the time, so role and engine read as two separate
  things ([#2754]).
- **Account chips show the weekly limit left.** Where you pick an account
  for a launch (the new-agent draft, the orchestrator's draft, the rotate
  sheet and onboarding), the choice is a row of chips. A chip shows the
  account's name, the percent of its weekly limit left and a small bar; the
  percent turns to the warning colour at 30% or less. The engine's active
  account has a green dot and a signed-out account is a dashed chip that
  cannot be picked. On a phone the row scrolls sideways and a long press
  shows the reset time. The runtime pill's account menu shows the same
  percent and bar on each row ([#2686]).
- **Remove any signed-in account, Main included.** **Remove** now works on
  the engine's own default account. Removing Main only forgets it: nothing
  under its home is touched, it leaves every list, picker and automatic
  selection, and its conversations stay readable. **Show Main again**, in
  the removal summary and in account setup, brings it back. Copilot
  accounts get the same control. When live work blocks a removal, the
  refusal lists up to five of those conversations as links and lets you
  cancel a pending sign-in in place. A removed account is never picked
  again: its project bindings are dropped and routing moves to an account
  that is still listed ([#2725]).
- **Claude Haiku 5.5 in the model list.** The `haiku` alias now runs Haiku
  5.5, shown as "Haiku 5.5", with its one-million-token context window.
  Haiku 4.5 stays selectable as `claude-haiku-4-5` ([#2750]).
- **A memory profile for each project.** **Learned rules** opens on a
  readable profile: an overall summary, then what this role, this project
  and this machine have learned. **Summarize** writes it with Claude Haiku
  5.5 on your Claude account and shows each part as it arrives; a part
  whose rules did not change is reused. A topic opens the rules behind it,
  and a failed refresh keeps the earlier text ([#2766]).
- **Learned rules can be rewritten, and their history can be undone.** A
  stage now gives one answer about rules: none, a rewrite of a rule it was
  given, or one new general rule. A rewrite keeps the rule's id and level,
  and the earlier text stays as a version you can return to. Agents read
  their rules in their engine instructions at every start, a resume and an
  account move included. A curator runs from the orchestrator's wakes,
  after ten new or rewritten rules or after six hours: it keeps, ranks,
  merges, widens and archives rules, and the **Learned rules** window shows
  each role's rules, rules awaiting the curator, earlier texts with
  **Return**, why a rule was archived, the curator's last and next run, and
  an **Undo** for a whole pass that keeps later writes. A fix round is
  asked for the check its role needed before the first review, quoting the
  findings it repaired. A concrete defect in the project goes to the
  orchestrator as a problem report and creates no task by itself.
  Orchestrators and the board maintainer now read shared rules too, and an
  orchestrator can leave or rewrite one outside a pipeline
  ([#2726], [#2768], [#2779], [#2787]).
- **One call answers "what is the fleet doing".** The new `agent_fleet`
  tool returns live and running agents counted by engine, model, effort and
  account, where they work (pipelines, the seat, elsewhere), stalled agents
  and waits on a provider limit, and each account's usage. Filters by
  pipeline, conversation, engine, model, effort, account and state return
  bounded rows. A seat sees its own project, a worker its own, and your own
  session sees all projects ([#2793]).
- **A long message goes as a text file.** A message over the size the
  engines accept used to be refused with HTTP 413. Delegatus now sends it
  as a complete UTF-8 `message.txt` attachment with a short instruction to
  read it in full, together with the files and images you attached. The
  sent bubble shows the file chip on desktop and phone, and **Retry**
  converts a message that was refused earlier. The orchestrator's
  `send_message` gets the same conversion ([#2802]).
- **A reviewed pull request that conflicts with its base refreshes
  itself.** With **Merge when the review passes** on, Delegatus used to
  stop at a conflict. It now starts successor work on the same task and
  branch: an agent merges the base and keeps both sides, a reviewer checks
  only that resolution for one round, and findings are fixed. The merge
  then waits for green checks as before. A conflict in meaning parks with
  the file and the hunk named, and another automatic refresh needs the base
  to move again ([#2777]).
- **Automatic releases, off by default.** In the seat tick
  panel a **Releases** block can prepare a release once 30 visible
  changes have gathered and twelve hours have passed since the last one,
  from a revision production has served for six hours. It stays off until
  you switch it on, and it also needs orchestrator wakes and automatic
  merging to be on. A release task then prepares the changelog and the
  version, retakes the README pictures, goes through visual and code
  review, and asks you before it publishes. **Ask before publishing** stays
  on until you switch it off, and the block shows the count of visible
  changes, the next eligible time and what a release is waiting for
  ([#2792]).
- **Relay: three abilities that wait for a switch or for the service.**
  **Create a clone** in a paired relay's card makes a new Celestia clone
  from a name, a username derived from it and a photo you upload, generate
  or skip; it appears only when the service's descriptor lists the feature.
  Relay runs report closed progress steps (accepted, thinking, reading the
  board, other tool work, the final answer) when the service advertises
  them, and expose no host text, paths or tool names. `relay_owner_history`
  lets an agent on this install and Voice Delegatus list the owner's
  eligible Celestia groups and read a page of a day or a date range; it
  ships behind the owner tools switch, which is off by default, author ids
  are discarded and the content is never logged or cached
  ([#2757], [#2770], [#2801]).
- **`spawn_agent` takes an account.** The tool's schema now offers an
  `account` field, and the launch honours it: the project's account binding
  is checked before the account is resolved and again when the launch is
  reserved, and a pinned launch never falls back to another account
  ([#2724]).
- **A stage parked on a limit or a login resumes when capacity returns.**
  A stage that stopped because every allowed account was out of quota or
  signed out is checked on every controller pass. A newly bound account, a
  successful sign-in or fresh room on an account resumes it in the same
  worktree, with its pins and controls kept ([#2737]).

### Changed
- **The board header is one row.** At every width the desktop header is one
  48 px row: the project name, accounts, a dot with the number of working
  agents, find joined with one filter, one **+** with a two-row menu for a
  task or an agent, the Orchestrator panel button, recent agents under an
  icon, ⋯ and **Needs you**. The Board and Conversations switch is gone:
  the Board is the one desktop view, and the recent agents list opens from
  its icon. Reason chips and the funnel became one filter beside the
  search, and **Hidden** moved into ⋯. When the row runs out of room it
  gives way in a fixed order (accounts into ⋯, labels to icons, narrower
  gaps, the search last) and nothing wraps ([#2782]).
- **The old Tasks panel is removed.** The desktop **Tasks** panel and its
  header button are gone, and nothing replaces them. Tasks the board does
  not draw are rows in the **Hidden** tray with **Show on board**, a task
  is created from **+** on the board, tasks of every project are on the
  Overview's board, and crowned favourites are pinned atop the needs-you
  panel ([#2799]).
- **Task cards are calm: closed by default, a timeline when opened.** A
  closed card shows a status dot and one state line that says who has the
  card and what stopped, with no buttons except **Answer** where you are
  really asked something. An opened card keeps everything it showed before
  and adds a timeline of the task's events, oldest first: lanes, attempts,
  review rounds, decision answers, pauses, merges. It shows the latest
  eight under "Earlier · N". Skip, Retry, retry the merge, leave the pull
  request open and the review answers moved from the card's face into its
  ⋯, on the phone's lane sheet and the pipeline screen too, each marked as
  a manual override on a lane the orchestrator handles. The orchestrator
  resolves stops by default: on its wake it clears a merge that can no
  longer happen, refreshes a conflicting branch and retries once checks are
  green. Amber marks only what you answer ([#2800]).
- **Board columns order by the newest work.** Inside a column, cards with
  work in flight come first, newest start first, then the newest agent
  work, then the last edit. In the Inbox, cards worked in the last three
  days stand above the priority queue. A hidden task with no explicit board
  choice is drawn again while one of its lanes is active or moved within
  three days. A card's age reads its last agent work ([#2794]).
- **The transcript keeps at least 60% of its column.** In the
  orchestrator's chat, the agent window, stage panels and on the phone, the
  composer takes only what that floor leaves: a long draft grows to the cap
  and then scrolls inside the field. Failed sends rest as one chip in the
  composer's row and their list opens above the field. The count of new
  messages floats over the feed's corner and takes no row. **Stop** is its
  own button beside **Send** while the agent works, so a message typed
  meanwhile queues behind the turn; Interrupt, Compact, Re-check and the
  terminal command are under **More actions**. "Attach in your terminal"
  is renamed **Copy terminal command**. The eye chip is removed together
  with automatic attachment: a turn no longer carries the card you happen
  to have open, and a task is attached only through the card's own button
  ([#2756]).
- **Needs you keeps only what you alone can decide.** A question from an
  agent the orchestrator started, a memory kill, a permission request, a
  parked lane, a spent review budget and a stopped merge go to the
  project's orchestrator first, which is woken with the question in the
  asker's words. With no orchestrator, or with its wakes off, they come to
  you. Delegatus clears waits its records prove settled, names the rule
  that cleared each, and **Undo** restores one and keeps that rule from
  clearing it again. Every remaining row says in one sentence what to
  choose and shows an orchestrator's question in full. A seat that cannot
  decide escalates through a decision form, and that form is then your only
  row for it ([#2769]).
- **A prototype decision saves at once.** Saving a decision no longer waits
  for the orchestrator. The review collapses into the saved decision as
  soon as it is written, and a quiet line says it is saved, being delivered
  or delivered. Delivery runs in the background, repeats after a restart or
  a deploy, goes to whoever holds the project's seat at that moment and
  never sends a decision twice ([#2747]).
- **Voice Delegatus asks the orchestrator less and more briefly.** The
  voice answers from what it can read, and "what can you do" from its own
  tool list. It sends the orchestrator one ask of at most 400 characters in
  your words and language, taken from your latest turn. It does not send a
  question again while that question's report is pending, unless you ask it
  to, and it relays reports whole and in order ([#2752]).
- **The sidebar shows each account's weekly limit.** A Claude account's
  line used to show its tightest window, so 36% of five hours hid 77% of
  the week. Every account line, in the compact view, under **All windows**
  and on the phone's accounts screen, now shows the weekly percent, or "no
  weekly data". The five-hour and tier figures stay in the tooltip and in
  their labelled rows ([#2763]).
- **Updating asks in Delegatus's own dialog.** Update, retry and install no
  longer open the browser's confirm box. The dialog names the target
  version, says Delegatus will restart and the page will reconnect, and
  lists the work running now by project, with each card's title and the
  role in words. On a phone it is a bottom sheet with its buttons pinned
  ([#2755]).
- **Agent activity is a dot that tells the truth.** A busy agent could be
  reported as stalled for hours when a stale catalogue answered first, and
  the board called a long check stalled after three minutes. Activity now
  reads the agent's newest transcript, its background tasks and the
  processes its turn started, and tells work, a running check and ten
  minutes of real idleness apart; a row it cannot verify shows no silence
  figure and no verdict. On the board it is an 8 px green, amber or red dot
  with a short popover on hover, focus or tap. The orchestrator is woken at
  once when one of its agents is verified idle ([#2783]).
- **Automatic merging waits only for required checks.** A reviewed pull
  request used to wait for queued optional jobs and for check names
  remembered from earlier heads. It now waits for the base branch's
  required checks; a finished failure from any reported check still stops
  the merge. A task marked to finish with its pipeline stays open until its
  pull request is recorded as merged, and a lane that published changes
  with no pull request gets a merge stop with **Try the merge again**
  ([#2723], [#2719]).
- **Work waits for the CPU in a queue with a bound.** Stages and heavy
  checks that wait for CPU pressure to fall now stand in one first-come
  queue that survives restarts. The head starts when pressure permits or
  after ten minutes, so a busy machine can no longer hold work without end.
  A waiting card reads "Waiting for the CPU queue · 2nd · up to 7 min". The
  wait now begins at 30% pressure and ends below 20% for ten seconds; it
  was 20% and 10% ([#2773], [#2789]).
- **A launch is refused when less than 2 GiB of RAM is available.** Before
  any agent starts, Delegatus checks the memory that can be reclaimed,
  whatever the lane count, swap use and memory-limit mode. A refusal names
  the measured RAM and the floor. An unreadable reading permits the launch
  ([#2709]).
- **A launch has a named task before its agent starts.** A launch creates
  its task with a usable title and a one-line brief up front: your title
  when you gave one, a short name derived from the prompt otherwise. A
  launch that fails before its first turn keeps that named card, and a
  retry reuses it ([#2700]).
- **Codex CLI versions are pinned.** Hosted Codex sessions and account
  operations support Codex CLI 0.154.0, 0.159.0 and 0.162.1. Any other
  version is refused before its app-server starts, with an error that names
  the supported versions. Every request Delegatus writes to Codex is
  checked against that version's schema first ([#2735]).
- **Agents Delegatus starts cannot stop processes by name or port.** A
  managed Claude or Codex agent that runs `pkill`, `killall`, `fuser -k` or
  an `lsof` or `pgrep` lookup piped into `kill` gets a refusal before the
  command runs,
  with the rule: stop a process by the PID you recorded, and probe on port
  0. It applies to terminal, headless and hosted launches and to resumes
  ([#2729]).
- **Transcript search runs outside the web server.** A search for a common
  word used to hold every other request until it finished. Searches from
  the page and from `search_transcripts` now run in one worker process with
  a 30-second deadline and a queue of 64, and the board keeps answering
  meanwhile. On Windows the worker's first start is given 15 seconds
  ([#2731], [#2772]).
- **Less memory and faster reads on an install with a long history.** An
  agent's MCP server passes its large reads (`conversation_messages`,
  `resources`, `operator_snapshot`, `board_snapshot`) to Delegatus and no
  longer loads the whole registry itself; in the measured case its heap
  growth fell from 156 MiB to 6.5 MiB. Finished conversations and launch
  receipts move to an archive inside the registry and stay resumable.
  Reads by key use an index, a write on a registry of about 30,000 rows
  fell from about 840 ms to a few milliseconds, and a restart no longer
  rereads the tail of every settled Claude transcript
  ([#2716], [#2714], [#2762], [#2720]).
- **An update waits for agents that are really working.** The wait before
  an automatic update now judges each recorded agent process from its own
  records: a finished or idle one releases at once, a busy one holds, and
  one whose state is unknown holds for at most five minutes with a visible
  reason. A standalone agent in the middle of a turn is no longer cut by an
  update ([#2555], [#2634]).
- **Approve a bug report inside a longer message.** The approving reply for
  an `issue_report` preview may now sit among other text, in English or
  Ukrainian, and one message can approve several previews by their digests.
  A refusal of the same report in that message wins. A yes with no digest
  is still refused, and the refusal explains what to write ([#2785]).
- **Reviewers must show that a failing test is new.** Review stages and
  review flows compare a failing test against the base commit: a failure
  the base shares goes in the notes, a failure only the head has blocks,
  and a missing comparison has to be resolved before the verdict ([#2736]).
- **The automatic task inbox scanner is removed.** The opt-in scanner that
  turned recent requests into board cards is gone together with
  `LLV_ENABLE_AUTO_TASK_INBOX`. Tasks you or an agent create and curator
  proposals you apply work as before, and existing cards are untouched
  ([#2721]).
- **The CPU placement installer prints stop and start.** After
  `node bin/install-cpu-placement.mjs`, apply the files with the reload,
  stop and start it prints. A plain restart could leave the service in its
  old control group, where the new CPU weight did nothing ([#2748]).

### Fixed
- **A second tab no longer freezes the board on the local address.** Opened
  over plain HTTP (`http://127.0.0.1:8898`), every tab held three connections
  for its live streams, and a browser allows six per address across all tabs.
  With two tabs open, every other request of both waited without end: cards
  and conversations stayed on their loading shapes, a launch or a sent message
  did not leave the browser, and a third tab did not load at all. A tab now
  carries its live streams over one connection instead of three, which leaves
  room for requests with up to five tabs open; a sixth still takes the last
  connection. Addresses served over HTTPS were never affected and are
  unchanged. `LLV_STREAM_MUX=0` restores a connection per stream ([#2684]).
- **A message sent to a Claude agent during its turn arrives once and shows
  in the feed.** A queued follow-up waits in Delegatus's own queue until the
  turn ends and is then delivered once, in order, with its images; a send
  you mark as an interrupt still interrupts. Messages that reached Claude
  while a turn was running, voice relays and orchestrator messages
  included, were read and answered by the agent while the feed never showed
  them. Each now has its row at its place in the conversation
  ([#2694], [#2743], [#2749]).
- **A delivered message no longer keeps its warning.** When the answer to a
  send was lost, the message could keep its delivery warning without end. The
  composer now looks the send up by its own key while the conversation is
  visible and settles the bubble with no second send. A send in progress
  also survives a cleanup that ran beside it, and a resend with the same
  key no longer resets its progress ([#2804], [#2699]).
- **Pipelines keep moving while the conversation scan is incomplete.**
  After a start, a scan that had not completed made every pipeline pass
  fail with an HTTP 500 and made orchestrator tools answer with a failure
  marked as final. A pass now does its pipeline work and puts off only the
  part that needs the scan, and a tool answers "still scanning, retry in
  5 s", which is safe to repeat ([#2805]).
- **Claude sign-in is no longer ended by other processes.** The code field
  vanished while you were still typing the code, because every agent's MCP
  server and every scan worker treated the open sign-in as a leftover and
  stopped it. Only the web server itself now recovers sign-ins. After a
  successful Claude or Codex sign-in the account's status and limits are
  read again before the panel reports success, so the sidebar stops showing
  the failure from before the sign-in. A draft launched before the account
  list loaded keeps the account you picked ([#2687], [#2776], [#2682]).
- **Stages survive a restart at more points.** A stage launched while
  Delegatus restarted could park with "staged launch was released before
  publication completed"; it is now retried once when the records prove
  nothing started. A launch cut by a runtime restart is probed and retried
  when no agent can still be running. Completed work is no longer repeated
  after a release or a restart, and a recovery clock no longer carries over
  from an earlier cut and parks a stage early. An orchestrator left with no
  host after a deploy gets the wake it was owed, and a deploy's wake no
  longer waits 40 minutes behind a turn that had already ended. A Codex
  stage interrupted by a runtime switch continues on its new profile
  ([#2688], [#2764], [#2713], [#2732], [#2697], [#2685], [#2734]).
- **A passed stage is no longer parked by its own commit or push.** When a
  pre-push check refuses a stage that already passed, its agent gets one
  repair turn with the refusal text, and the stage is committed and
  published again; a second refusal parks with both causes kept, a crash in
  between included. A commit that outlasts a minute is retried with backoff
  and hooks get fifteen minutes. A read-only stage commits its outputs when
  its worktree has no `node_modules`. A commit restored during
  reconciliation is checked for a personal identity, credentials and home
  paths before any ref moves, and a controller that died during a hook no
  longer leaves an index lock that parks the next stage
  ([#2727], [#2708], [#2765], [#2780], [#2722]).
- **The Telegram connector ends with Delegatus.** Its runner outlived every
  restart, a later start adopted it even from an older release, and it kept
  the service in its old control group. The runner now exits when its
  Delegatus exits, a crash included, and a runner left by another release
  is stopped and replaced. Large Telegram reads run one at a time, and a daily
  report that failed after a restart keeps its original window in place of
  a wider one on every retry ([#2689], [#2715]).
- **Board maintenance leaves merged tasks in Done.** The maintainer could
  move a merged task back to Assigned while its deployment was pending. It
  now keeps Done and records the deployment's progress in the task's note
  ([#2753]).
- **Account removal is stricter about what it deletes.** A file replaced
  between the check and the deletion is kept and named. Homes retired
  earlier are moved to the archive and reported. A launch queued for one
  account blocks only that account's removal. The account policy read
  returns a project's restriction when the project is named by its display
  name, and refuses an unknown or ambiguous name
  ([#2698], [#2712], [#2717]).
- **A working orchestrator no longer shows an old failure.** The banner
  "The last designation failed / database is locked" could stay for hours
  after the seat recovered. It now clears once a live host is observed or a
  later designation succeeds, a busy database is retried three times before
  it counts as a failure, and the phone's banner carries the failure's date
  and time ([#2786]).
- **Phone menus cannot scroll sideways.** One line that would not shrink
  could make an open ⋯ sheet slide sideways. Every phone sheet now clips
  its width, and a long state phrase in the conversation menu wraps
  ([#2778]).
- **The voice finds work by its pull request number.** "PR 2800" returned
  nothing, because the search matched those words against titles. A pull
  request reference now matches the pipelines and tasks linked to it,
  finished ones included. The voice refuses a read with an explanation when
  its project is missing, stale or ambiguous ([#2807]).
- **The relay owner's requests run.** With **Full agent for the owner** on,
  a verified owner's request was refused at the hand-off to the
  orchestrator and stayed queued. It is now admitted, and its board task
  starts assigned so the orchestrator wakes for it. A reply to a published
  report reaches the orchestrator that filed it, with the report and the
  owner's answer quoted ([#2759]).
- **Your own message keeps its bubble when a lookup fails.** A message you
  sent to a Claude agent could keep the styling of a system message after
  one failed read of who sent it. The read is now retried on its usual
  schedule ([#2696]).
- **Agent tools keep working while a conversation moves accounts.** The
  move withdrew the old agent's access to the Delegatus tools before the
  hand-over committed. Two Codex agents sharing a connection could also
  cancel or overwrite each other's calls; each client now has its own
  session ([#2704]).
- **The CLI and the updater finish cleanly.** A CLI that failed during
  startup could exit while processes it had started were still alive; it
  now waits for them to stop and keeps its exit status. An update step
  whose process had finished just as its deadline arrived is read as its
  real result, and a step whose process vanished ends within a bound
  ([#2733], [#2711]).
- **A start no longer fails on a locked journal.** The process that keeps
  agents running across restarts could exit at startup with "database is
  locked" when another reader had its journal open at that moment. The busy
  wait is now set before the first statement that reads the file
  ([#2803]).
- **Temporary directories in use are not swept.** A directory whose owner
  was still running could be removed once it passed the age limit. A live
  owner now protects its directory until it exits ([#2718]).
- **Landing page.** The hero demo's task cards land opaque, so the deck in
  the Inbox no longer shows one card's text through another, and on a touch
  phone the page scrolls natively over the demo frames
  ([#2691], [#2775]).

### Maintainer notes
- The candidate performance gate in `verify-candidate` runs a release
  against a synthetic registry of about 30,000 rows with two releases
  handing live workers over, concurrent writers and eight Chromium views,
  and refuses a candidate that breaches a bound. Run it locally with
  `bun scripts/verify-viewer-runtime.ts --performance` ([#2762]).
- Heavy commands share the CPU queue through `scripts/gate-slot.sh`, and
  time spent waiting in it is excluded from Git command, hook, test
  comparison and owned-runner budgets ([#2773]).
- `scripts/deploy-checkout.py` stops the service, waits up to 30 seconds
  for the old control group to be released, lists survivors with their
  proof and then starts; it also admits a verified launcher ancestor of the
  service's main process and refuses a web server child from an older
  release ([#2748], [#2740]).
- `scripts/release-verify.ts` reads a release's paths, README provenance,
  immutable tag, npm package, Docker tags and macOS check, and
  `docs/RELEASING.md` describes the release procedure ([#2792]).
- `scripts/generate-codex-protocol.ts` regenerates the pinned Codex
  app-server schemas for a new CLI version ([#2735]).
- `scripts/delivery-phase-report.ts` prints the p50 and p95 time a send
  spent in each delivery phase for a time window; delivery progress now
  keeps up to 128 phase entries and the arrival timestamps ([#2730]).
- `scripts/review-export.ts` exports an exact commit into stage scratch for
  a reviewer and borrows the lane's installed dependencies when the
  manifests, lockfile and patches match; review-history exports remove
  credentials by one key classifier ([#2718]).
- The privacy gate reads a split GitHub token only with its prefix boundary
  and a complete body, so template badges stop matching; it scans a 3.5 MB
  range in 268 seconds where it timed out at 900, and a repeated local scan
  uses about a tenth of the CPU. A repair pull request can pass when the
  default branch's own privacy self-tests are red
  ([#2701], [#2774], [#2795], [#2702]).
- The merger lets a reviewed replacement of a test supersede unchanged
  copies of the same base version, so an unrelated member's old test no
  longer vetoes it ([#2705]).
- Keyed message admission reads through the conversation index, the MCP
  probe receives its configured deadline and cleans up its child, and the
  capture drivers bind port 0 and own the server they start
  ([#2707], [#2710]).
- `ajv` and `ajv-formats` are explicit development dependencies, and the
  dated exception for the local `braces` mitigation is renewed ([#2771]).
- New documents: the model outcome analysis for pipelines since 6 October
  and the audit of mechanisms that remain duplicated ([#2690], [#2693]).

## [1.11.0] — 2026-10-10

### Added
- **Memory on a message shows what it added.** When shared memory adds
  memories to a message you sent, a chip under the message reads
  **Memory · 3**, with the count. A click, a tap or Enter opens it to the
  titles, each in full on its own row, and a title opens its memory file in
  the document preview. When memory looked and found nothing that fits, a
  muted line reads **Memory: nothing relevant**; an ordinary turn shows
  nothing. The chip appears once the delivery is confirmed and moves only
  what is below your message. It works in Claude, Codex and orchestrator
  conversations, and on a phone it is a 44 px target ([#2556]).
- **Pinch to zoom in the image preview on a phone.** In the file preview and
  in the fullscreen viewer, two fingers zoom about the point between them,
  one finger pans a zoomed picture and a double tap goes between fit and
  zoomed, while the page itself stays still. At fit, the fullscreen viewer
  steps to the next or previous picture with a sideways swipe and closes
  with a drag up or down ([#2553]).
- **The orchestrator offers a bug report when a Delegatus tool fails.** It
  asks in its chat, with suggested replies, whether to prepare a report. An
  `issue-reporter` agent gathers the evidence, looks for a duplicate among
  the open issues, writes the report, runs the privacy hint tool and makes
  its own privacy judgment of the whole text. The chat shows the exact title
  and body beside that judgment and a short list of the hints that remain. A
  hint can be a false alarm and never blocks a preview. You decide last, and
  `issue_report` files the report only with your approval of that exact text
  ([#2530]).
- **Prototype review on a task.** An agent can publish screens for you to
  judge as a review on a task: up to nine numbered variants, each with a name
  and a short description. The card's foot gets a **Prototype** button that
  marks a round you have not opened, one you opened and not decided, and a
  decision with the numbers you chose. Above the orchestrator's composer,
  "Prototype ready" names the review and jumps to it, and a waiting review
  counts in **Needs you**. The review shows one picture at a time with a strip
  of thumbnails, an original beside its change or under a slider, and a video
  in place; ← and → step through the pictures and 1 to 9 toggle a variant.
  Choose one variant or several, add a comment, typed or dictated, and save.
  The choice goes to the project's orchestrator once, as your own message,
  and survives a reload; a send that failed keeps the decision and offers a
  retry. Earlier rounds open from the review's header. The pictures are
  copied into the state directory and nothing is uploaded. Copies for tasks
  finished more than 30 days ago are retired; the variants and decisions
  stay, and the review says on which date the pictures went, as "5 Oct 2026".
  Agents publish with `publish_prototype_review` and read your choice with
  `read_prototype_review`, and design and UI stages are told to use them
  ([#2544], [#2589]).
- **The orchestrator's actions show on the board as wires.** When the
  orchestrator starts a pipeline, launches a stage of a pipeline it owns,
  creates a task or moves one, a wire runs from its seat along the top of the
  board and down beside the card's column into the card, and a pulse rings
  the card. The wire holds for a minute, then fades; another action on the
  same card restarts its minute. More than six actions in one board update
  draw nothing, and cards scrolled out of view are counted at the column's
  edge. On a phone a line down the left margin joins the seat to the cards of
  the open tab. At rest the board draws nothing, and under reduced motion a
  wire appears and goes without animation. A task now records who last
  changed its status, so only the orchestrator's own actions draw a wire.
  A wire takes the route with the fewest bends, then the shortest, in every
  layout of the board. Hovering a wire thickens it and shows its task's
  title; a click, Enter or Space scrolls to the card, focuses it and flashes
  it, and Tab reaches each wire. On a phone a tap does the same. While you
  scroll, the card's end of the wire moves with the card in the same frame
  in browsers that support scroll timelines ([#2565], [#2601], [#2683]).
- **A visual critic role.** **Visual critic** judges only the rendered
  screens of a change. It renders the frames itself at desktop and phone
  sizes, in English and Ukrainian, light and dark, and reports each ugly spot
  and each piece of information you do not need, naming its frames. It is
  read-only, starts no other agents, runs on Claude Opus at high effort by
  default and can be changed in **Roles: engine and model** like any other
  role. It can be a pipeline stage or started with `spawn_agent`, and the
  orchestrator's interface lanes now end with it ([#2578]).
- **The external relay knows who is asking.** A relay request can carry who
  asked, with their rights in the chat, a short memory of the chat and an
  index of the service's own tools; such requests used to be declined as
  invalid. The answering agent reads them as data, and when one of the
  service's tools fits the question better, it hands the question back to
  the service. Every answer is kept, read-only, for 30 days. The member
  limit counts runs per person and chat; chat admins and owners are exempt
  ([#2562]).
- **Agents learn from earlier stages.** When a pipeline stage reports, its
  agent is asked for one to three short rules: a kind of mistake and how to
  avoid it, with a one-line reason, meant for its role in this project, for
  every role in the project or for every project on this machine. The next
  agent it applies to starts with them in a "Learned rules" block under its
  brief. Review and verification stages stay clean: they get no rules and
  leave none. **Learned rules** on the board's ⋯ (among the project rules on
  a phone) opens a window with the three groups side by side. It says what a
  new agent of the shown role starts with, shows a rule's reason on hover or
  a tap, and removes a rule with ×, with Undo. A line under a stage's report
  says which rules it left. A rule that repeats another word for word merges
  into it, and each group keeps at most 10 000 characters by archiving its
  oldest rule. Rule text stays on this machine: it is held back from what a
  stage passes on, from linked boards and from bridge reports, and a
  pipeline's publication checks for it. `LLV_ROLE_MEMORY=off` turns the
  feature off ([#2609]).
- **The orchestrator can hand over to a fresh one at a context threshold.**
  The seat tick settings have an **Auto-rotation** section with a
  percentage ("Rotate when context reaches, %"), off by default. Once the
  orchestrator's context reaches it, a fresh orchestrator takes over with a
  handoff at the next idle moment, after the running turn has ended. The
  board shows a card: "Orchestrator replaced", or "Automatic rotation
  failed" with the time of the next try while the current one keeps
  working. The rotation advice in the seat's header now reads the context
  as it is after a compaction, with the same window size the sidebar uses;
  a large transcript or many compactions no longer recommend a rotation by
  themselves ([#2645], [#2667]).
- **Voice Delegatus, a character you talk to on the desktop.** **Voice
  Delegatus** in Settings shows a floating companion that you talk to by
  voice. It answers about the board itself: tasks, pipelines with their
  roles and verdicts, and a prototype review with its pictures. It sends
  work to the project's orchestrator as soon as you ask, and asks you first
  only when the request is critical or it is unsure what you meant. The
  orchestrator's new reports are spoken once and stay in the call's
  transcript as cards, also after you hang up. A call carries on when you
  switch projects and works on the project in view or the one you name. It
  needs your OpenAI API key, kept in a file only your account can read, and
  has a monthly spend cap; the cost of the call and of the month show in the
  transcript's header and in the phone's settings, marked as an estimate
  when OpenAI did not confirm the final usage. The companion skips cards
  scrolled out of view when it measures the page, so a full board stays
  responsive while it is on ([#2642], [#2681], [#2672], [#2673]).
- **A prototype review can ask questions first.** When a request leaves
  important choices open, an agent can publish a short questionnaire of
  three to seven questions in the prototype review, with or without
  pictures. You answer all of them in one message or skip to the
  recommended answers, and the orchestrator is told to reach that shared
  understanding before work starts ([#2658]).
- **Change a running stage's model, effort, speed or account from its
  conversation.** In the conversation of a running pipeline stage, the
  runtime selector in the composer now switches the stage itself: the same
  attempt continues on your choice, in the same worktree and branch. The
  selector spins while the switch runs and, when a switch fails, names the
  model or the account; it says the stage stopped only once the stop is
  confirmed. On a phone the sheet says the change applies at once. A change
  of engine stays with the orchestrator ([#2511]).
- **Orchestrators on linked installs can message each other.** A project's
  orchestrator can send a message to the orchestrator of a shared project
  on a linked machine, and activity on a shared project names the seat,
  role, task and stage behind it. Each message arrives once, through
  retries, restarts and rotations, and sharing and permissions are checked
  on both sides. Both installs need this release; update the one that grants
  access first ([#2660]).
- **A finding that comes back updates its task.** An agent that reports the
  same finding again, such as a maintenance check, can tag its task with a
  finding key. A repeat then raises that task's count and last-seen time,
  and the card's state line starts with the count and how long ago it was
  last seen, with the exact time on hover. A
  repeat after the task is done opens a new task linked to the old one
  ([#2656]).
- **The external relay can use the service's own tools.** When a paired
  relay service offers its tools with a request, the answering agent reads
  with them for a bounded number of rounds, and for a requester who is
  allowed to, performs at most one action per round and waits for its
  confirmation. An action whose outcome is unknown ends the calling, and the
  answer says so. Three more relay abilities ship switched off: a
  conversation per chat with `/compact`, the owner's tools, and **Full agent
  for the owner** on a target, which runs the relay owner's requests as
  ordinary Delegatus agents with full access to this computer, trusting the
  relay service to say who the owner is ([#2622], [#2624], [#2639],
  [#2675], [#2677]).

### Changed
- **The left sidebar is one tidy panel with a compact system block.** Every
  project name, section label and line of the system block starts on one
  left edge. A project row is one line: the name, the count waiting on you,
  the count working and a short age such as `11m`; the conversation count
  moved to the row's tooltip. Sections read "Pinned 2", "Projects 4" and
  "Archive 2", with the archive folding under the list. The list takes the
  height the old footer used: about 649 px of a 900 px window, where it had
  336. The system block has one line per reading: free RAM and swap, each
  account with its engine and what is left of its tightest window, Copilot
  and Telegram, and every bar draws what is left. **All windows** in the
  block's header adds each account's plan and every limit window with its
  reset time, and the choice is remembered. In the compact view every Claude
  and Codex account has its own line with its own reading, and a click on an
  account that is not active opens the accounts panel on it. The phone keeps
  its own project sheet ([#2554], [#2653]).
- **Work for another project goes from seat to seat.** An orchestrator's
  `create_task`, `create_pipeline` or `spawn_agent` aimed at another project
  is refused before anything starts, with a pointer to
  `send_message_to_orchestrator`, so each project's orchestrator keeps its
  own board. When you asked for the work directly, the seat quotes your
  request in `crossProjectRequest` and the call goes through ([#2530]).
- **A merge batch lands its healthy pull requests.** The merger compares the
  batch's tests with main by name, lets through the failures main already
  has, confirms each new failure and finds the pull request behind it by
  taking candidates out one at a time. The healthy pull requests land in
  their order; the one that broke a test keeps its reviewed head, and the
  report names the failing tests ([#2549]).
- **The header menu is short, and Settings is a page of it.** The ⋯ at the
  top of the sidebar opened 13 rows over 437 px; it now opens at 215 px.
  Three icon cells lead it: **Activity**, **Team** and **Updates**. Below
  them stand **Open on phone** with its QR code, **Settings**, **Help and
  learning** (the setup guide and the interface walk) and, for a signed-in
  member, **Sign out**. Settings opens as a page with a back row: language,
  notifications, shared memory, the OpenRouter key, **Roles: engine and
  model**, dictation, linked installs, **Chat relay** and **Install ping**.
  The Settings row and the shared memory row say memory's state in a word:
  working with this month's count, off, key needed, or capped until the 1st.
  Memory's page has the project's switch, the reason memory is not added
  with its action beside it (**Enter the key** opens the field right there),
  and the month's figures; the OpenRouter key has a page of its own. The
  **Install ping** dialog now holds only the ping. On a phone the board menu
  holds the same entries without scrolling, with the project's switches and
  Archive on a **Project rules** page. Every entry of the old menu is still
  there ([#2579]).
- **A task card's ⋯ is a compact menu.** It took the whole window (456 by
  884 px in Ukrainian, scrolling, with 30 controls) and now opens at 300 by
  280 px: the four columns in one row with the current one marked; four icon
  actions to rename, describe, attach a pull request or issue, and hide,
  with a line saying what hiding leaves running ("Hide: 2 agents keep
  working") or why the card cannot be hidden; the three priorities in a row,
  with "Top of the Inbox" and "Bottom of the Inbox" under High and Low; then
  **Appearance** and **More**, which open in place, and **Pipeline actions**,
  which opens as a page. Moving, hiding, renaming and setting a priority are
  still two presses, and Enter, E, H and I work as before. A column's ⋯, a
  conversation's ⋯ and the board's ⋯ follow the same layout; the board's ⋯
  keeps **Merging and syncing** and **Orchestrator** as pages and opens at
  192 px, down from 491. On a phone, the card's long-press sheet shows the
  other columns as a row of cells, and the task's ⋯ shows its actions as
  cells. A section always opens under its own row ([#2557]).
- **Production gets CPU priority over tests and pipeline work.** On Linux
  with a systemd user manager, agents you talk to run with ten times the CPU
  weight of pipeline stages, flow reviewers, workflow stages, gates, workflow
  setup, pipeline publication and release builds. That work runs in its own
  slice with 300% of a CPU per process tree and 75% of the machine for all of
  it together, whatever the memory mode, and hosts picked up again after a
  restart or moved to another account keep it. A new pipeline or workflow
  stage, workflow setup, publication install, release build or gate waits
  while CPU pressure is high and says so in its detail line or log; your
  messages never wait. Where this placement should work and cannot,
  including a slice where the kernel applies no CPU controls, that work
  stops with the reason (`DELEGATUS_AGENT_CPU=off` opts out). All of this
  applies on its own. The service itself, the web server and the runtime
  host, gets the same priority only once you ask for it:
  `node bin/install-cpu-placement.mjs` writes three systemd files and prints
  the reload and restart that apply them, and runs neither, so you pick the
  moment ([#2574]).
- **A wait for a free worker slot reads as one.** An orchestrator could mark
  a task waiting for a worker slot with the resource kind, and the card read
  "Queued: waiting for resources" while the machine had memory to spare. The
  task tools now tell agents that a slot wait is `worker` ("Queued: waiting
  for a free worker"), that `resource` is a shortage of memory or disk named
  in the note, and that `limit` is an account usage limit. The hold editor's
  options read "Free worker slot" and "Machine resources (memory, disk)", and
  a resource hold shows its note on the card ([#2575]).
- **The interface stays quick on a busy machine.** Under load, the runtime
  summary and snapshot the interface reads took more than a second each,
  because other requests copied the whole task list and agent registry every
  time. Those readers now share one read-only copy, and both answer in about
  30 ms under the same load. The snapshot is handed on in the bytes the
  runtime sent, with no second decoding and encoding. A request to the
  runtime now waits 10 s before it gives up, and 30 s for a snapshot; it was
  3 s and 10 s ([#2582], [#2590]).

- **An agent opens in one window, with the open agents listed on its left.**
  A stage chip, a graph node, a conversation row, a past attempt or a link
  no longer expands the agent inside its card: it opens in one large window
  over the board, and the board keeps its layout. The open agents are listed
  on the window's left; a row brings its agent into the reader, ‹ › and
  Alt+J / Alt+K step through them, × on a row closes that agent and **Close
  all** closes every one. Esc or the corner × closes the window and keeps
  the agents behind a pill in the header, which brings it back. The
  orchestrator's seat has an expand button again, before Fold, that opens it
  in the same window. On a phone, a swipe that lands on another task's agent
  names that task for three seconds ([#2612], [#2659]).
- **New agent: the form is the composer.** **+ Agent** opens a conversation
  composer with the cursor already in the field. Type or dictate, add
  images, pick the engine, model and reasoning in the runtime pill (and the
  account, if you want one), then press Send or Enter. The pane becomes the
  conversation, and your first message stays where it was ([#2559]).
- **Every "working" number counts the same thing.** The sidebar's project
  row, the Overview, the board header, each column, a card and the phone now
  count agents whose turn is running right now. Subagents, background
  commands, pipelines and workflows are no longer added in, so the sidebar
  and the board no longer show different numbers for one project. The
  Overview's top line reads "N agents working in M projects", and its "need
  you" count matches the sidebar's ([#2604]).
- **The seat tick chip is a switch.** The tick chip in the orchestrator's
  header, and the seat row on a phone, became a switch with four stops: off,
  every 4 hours, every hour (the default) and every 10 minutes. Drag or flick
  it to change the interval; a click or a tap without moving opens the
  settings as before ([#2602]).
- **«Needs you» holds only what waits on you.** Results that a rule or the
  orchestrator settled go to the report log as completed lines, with links
  to the task and the pull request. A message an agent sent that is still
  being delivered no longer asks for you, and routine upkeep, such as a
  card's age or a task with no one on it, becomes a report; a concrete
  question that blocks work still asks. A prototype review has **Hide**
  beside its choice, which takes the round off both waiting lists at once,
  keeps its history and can be undone. The orchestrator's board
  maintenance can read the project's «Needs you» list and clear rows that
  no longer ask, with an optional reason and undo ([#2668], [#2638]).
- **A review budget is fixed when the pipeline is created.** A review gate
  with N rounds runs N reviews, fixes the findings of the last one and goes
  on to merge under the existing merge setting and required checks, with no
  extra re-check and no follow-up task. A request for more rounds, or for a
  higher budget on a gate already passed, is refused with the reason
  ([#2668]).
- **Finished lanes free their disk, and the sidebar warns before it fills.**
  Finished design, research, review, closed and abandoned lanes are cleaned
  up four days after they settle, when every commit is safe on the remote
  or nothing was committed; unpublished commits and kept evidence stay, with
  the reason. When a volume runs low, the system block shows a "Disk" line
  for it in the warning or danger colour and names what takes the most
  space, such as "Most space: Worktrees 187 GiB, Temp 15 GiB". While a
  volume a new lane needs is critically low, the lane waits with that
  reason and tries again every minute; running agents carry on ([#2571]).
- **Worktree sessions regroup under their repository by themselves.** A
  sibling checkout of a repository, made with `git worktree add
  ../repo-lane-3` for example, is remembered while it exists, so its
  sessions stay in the repository's project after the checkout is deleted.
  Older sessions that had split into a project of their own are folded back
  at startup and after a full rescan, when a recorded mapping, the
  transcript's own repository hint or a branch confirms it; a matching name
  alone never folds anything. There is nothing to press, and
  `backfill_worktree_projects` stays as a read-only preview ([#2670],
  [#2676]).
- **Prototype review on a phone fills the screen.** The review takes the
  whole screen, a frame takes its full width at its own size and scrolls,
  and the footer with your choice stays pinned under it. A tap opens the
  frame full screen, where two fingers zoom and a sideways swipe goes to the
  next frame of the same variant ([#2607]).
- **The relay card is a compact settings card.** A relay shows its status
  on one line, with Pause, Resume and Disconnect behind its ⋯. Each target
  is one folded row with its engine, model, running count, member limit and
  effort, and unfolds in place to the same engine, model and effort controls
  as the new-agent form. Relay chats appear in the conversation list
  ([#2661]).
- **Orchestrator tools take a project's display name.** A project can be
  named by its key, an earlier key or the name the sidebar shows. An
  unknown name is refused plainly before anything starts, and an ambiguous
  one lists the candidates ([#2636]).
- **A merged lane wakes its orchestrator.** When a lane finished before its
  pull request merged, the merge later wakes the project's orchestrator
  with the lane, the pull request and the merged commit, also after a
  rotation; several merges share one wake ([#2654]).
- **Helpers of a stage join its task.** An agent that a pipeline stage
  starts with `spawn_agent` joins the stage's task, and no placeholder card
  appears for it ([#2655]).
- **Launching a deployer needs the deploy confirmation.** `spawn_agent`
  takes `confirm: "deploy"` for a deployer, and only the project's
  orchestrator or your own session may launch one ([#2644]).
- **The landing page plays a board demo.** The hero is a board that runs by
  itself: a project gets its orchestrator, a request becomes three tasks,
  two of them go through build, review and verify, and one merges. A pause
  button stops it, and a phone gets its own layout ([#2665]).

### Fixed
- **Work cut by a Delegatus restart continues by itself.** A deploy, a
  self-update or a crash recovery used to leave a pipeline stage that was
  near the end of its work failed as "completed without a valid final JSON
  verdict" until someone pressed retry. The release and the booting
  Delegatus now record every turn they cut. A stage cut that way is retried
  once in the same worktree, keeping uncommitted work, and its first message
  says the previous attempt was cut and quotes what it last said. Each later
  restart that cuts a replacement gets its own fresh attempt; a replacement
  that is interrupted again within the same start, with no restart behind
  it, parks the stage for a decision. A stage whose turn a provider failure
  had already ended keeps its provider recovery and spends no restart retry.
  A spawned agent whose turn was cut, including one waiting on a background command the
  restart killed, gets one message saying so, so it re-checks what it was
  waiting for. The checkout deploy verdict lists the conversations its
  restart interrupted, with the pipeline stage when there is one; when those
  records cannot be read or are incomplete, it says the list is unknown and
  does not pass. A stage transcript that cannot be read whole is never taken
  as proof of a cut. Whether a turn was cut is decided from the engine
  host's own record of the turn it started, so a message accepted moments
  before the restart, a Codex turn whose shutdown wrote an abort, and work an
  agent began by itself after a background task reported are all continued.
  A conversation whose records cannot be read yet is left untouched and
  asked again within seconds, in the same Delegatus, before anything takes
  it over. A background command the agent was already told about is never
  reported a second time, a turn that finishes by itself while Delegatus is
  still taking the conversation over gets no message, and a damaged record
  of background work holds the conversation until it can be read. A
  continuation that a second abort cut is continued again, Codex replaying its settings after a restart no longer hides the
  cut, and an automatic notice that arrives after the restart, such as a
  finished review, no longer cancels the recovery as if you had stopped it
  ([#2570], [#2666], [#2679]).
- **Telegram never stops an agent from starting, and a connection that can be
  restored is restored by the start itself.** A conversation that holds the
  Telegram tool and whose agent was not running used to refuse every message
  whenever the Telegram connection did not read connected, and a new agent
  that asked for the tool was refused outright. Now the start looks at why.
  If you are signed in and the connection is only down (after a restart or
  an update, or after one failed check), it reconnects, waiting at most
  twenty seconds, and the agent starts with the tool. If Telegram was never
  connected on this machine, or you signed out, the tool is left out and
  nothing is asked of you; an agent started there is no longer given the
  tool on paper. If Telegram needs you (it ended your session, or the
  reconnect failed), the agent starts without the tool, is told so in one
  line, and the orchestrator seat shows one line with what to do. The tool
  returns on the next start after you reconnect. Access you withdrew still
  refuses the start. After a restart the connection now comes back on its
  own even with daily reports switched off. After an update, the new version
  takes over the Telegram process the previous version left running; it used
  to refuse that process on every check, so Telegram stayed in an error until
  the machine was restarted and signing out failed too. A start that arrives
  while the connection is being checked waits for that check and gets the
  tool only once it is confirmed. The rotation banner and the "not
  delivered" reasons on this path read in the interface language, one line
  per cause, each with what to do ([#2517]).
- **The delivery check card can be discarded, and says when the check is
  over.** **Discard** on a send whose arrival was never verified answered
  "delivery discard could not be recorded durably" for an older failure, or
  for one whose reservation had been compacted. It now removes the card, and
  the discard holds through a restart and a late acknowledgement. Once the
  delivery check has ended, the card reads "Delivery unconfirmed"; it used
  to read "Checking delivery…" indefinitely. The card is compact: the status
  is said once, the message takes two lines with **Show all**, Retry and
  Discard are the size of the receipt chips (44 px on a phone), and a relay
  from another orchestrator reads "Agent relay · project" with its full
  wording on hover. During an account handover, Discard is disabled and says
  when it becomes available ([#2545]).
- **A right click on a zoomed picture leaves it in place.** In the file
  preview and the fullscreen viewer, a right click, a middle click or a
  click with a modifier captured the pointer, so after **Copy image** the
  picture followed the mouse. Such a click now moves nothing, and the
  browser's menu opens on the picture itself. A pan ends on release, on a
  lost capture and when the window loses focus. The wheel and a trackpad
  pinch zoom about the cursor, and zooming out stops at fit ([#2553]).
- **Resuming a large Codex conversation is quick again.** The step that trims
  an oversized replay searched to the end of a line once for every string in
  it, which cost tens of seconds of CPU on each resume of a large thread. It
  now reads each frame once ([#2569]).
- **Shared memory adds memories to your messages again.** The search left
  out every memory of the engine receiving the message, so a Claude
  orchestrator's turns found almost nothing to choose from and nothing was
  added. It now searches the topics of both engines, leaving out only what
  the receiving agent already loads, and includes memories recorded under an
  earlier name of the same project when Delegatus can prove the folder is
  the same. A brief from the new-agent form counts as your message; a launch
  by another agent, a pipeline or board maintenance does not. The memory
  status line explains your last message: no candidates, no match, the cap,
  a timeout or a delivery not yet confirmed ([#2540]).
- **A message sent while its conversation switches accounts is accepted at
  once and says why it waits.** It used to sit with no reason shown for up
  to two minutes and then read "Delivery couldn't be confirmed", although it
  arrived once. It is now recorded straight away, and the composer reads
  "Switching accounts — your message goes out right after", or, while a turn
  is still running, that the switch waits for the turn to end. The message
  goes out once to whichever account holds the conversation by then, and an
  arrival after the composer gave up on it clears that line. A switch that
  fails says the message waits for a retry or a cancel ([#2573]).
- **A board column holds still while you scroll it.** Near the end of a long
  column, cards above the window shrank once they left view and the column
  jumped back on its own; a card above the window that grew on a refresh, or
  a task that arrived there, pushed the cards you were reading. Cards now
  keep their height out of view, a column keeps its place when something
  above it changes size, and a column that widens under the mouse keeps the
  first card you see where it was ([#2563]).
- **A control's hint closes when you click the control.** After a click on
  **Compact** in a conversation's control strip, its hint stayed on screen,
  and it was still there after a switch to another orchestrator or project.
  A hint now closes on its click, when its control becomes disabled, on a
  press or a key elsewhere, and when the view moves to another conversation.
  Focus from a mouse click opens no hint; keyboard focus still does. This
  holds for every hint in the product, Send with an empty field included
  ([#2561]).
- **A finished stage leaves no "not delivered" chips and stops streaming
  within seconds.** After a pipeline stage passed and its Codex agent wrote a
  long final answer, the agent's card kept streaming text for minutes and
  collected red "not delivered: idle-retirement-deferred" chips. The answer
  was passed on a few characters at a time; what is already there now goes in
  one piece, so a 61 000-character answer arrives in a handful of writes and
  the card settles when the agent does. Retiring an idle agent never shows a
  chip; a message of yours that failed and a stop you asked for still do
  ([#2567]).
- **A follow-up pipeline on an existing pull request branch finishes its
  stage.** A pipeline started on the branch of a pull request opened by an
  earlier, finished pipeline ran its stage and pushed, then stopped with
  "another pipeline owns the stage branch" and waited for a decision. A
  completed or closed pipeline with no active delivery no longer holds its
  branch; a running or parked one still does ([#2581]).

- **A stage that hits an account limit continues on its own.** When a
  stage's provider limit runs out, Delegatus first tries every other allowed
  account of the same engine. When none has room, the stage waits for the
  reset the provider named, or 30 minutes when it named none, and then
  continues in its worktree, also after a restart. A stage pinned to one
  account keeps that account ([#2537]).
- **An orchestrator whose login expired is noticed.** When the
  orchestrator's turns fail on authentication, the seat tick tells you once
  and moves the orchestrator to another allowed account with room, or
  pauses its wakes when there is none. It used to keep waking a seat that
  could not answer, once for nine hours ([#2617]).
- **The rotated orchestrator stays on screen.** After a rotation started
  from a phone, the view could jump back to the old orchestrator once the
  new one had a transcript, and reopening the new one could show its
  mandate as a message from you ([#2674]).
- **Create works on a vacated seat from a phone and on every retry.** When
  an orchestrator's conversation was gone, Create on a phone, and **Try
  again** on the desktop after a failed attempt, kept failing because the
  request did not say it replaced the old seat ([#2627]).
- **An idle orchestrator hears about finished work on time.** A child that
  finishes is reported at the next check even right after another wake,
  and running work keeps its reminders at the interval you set. A deploy
  the orchestrator requested keeps its attribution when the reply to the
  request was lost ([#2632]).
- **Sending right after an account switch no longer hangs.** A message sent
  just after you picked another account could wait ten minutes and fail as
  not delivered; it now goes out on the new account once the switch ends. A
  switch also finishes 10–19 s sooner, the agent stays on its card while it
  runs, and "not delivered" clears as soon as the message arrives
  ([#2597]).
- **A message that waits says why.** A message held between acceptance and
  its agent shows the reason on its row and its receipt chip within about
  8 s, with the attempt and the next check. One slow conversation no longer
  holds up the messages of the others, and a stalled send is recovered
  without being sent twice ([#2572]).
- **Re-check on the composer's delivery notice works.** For a message
  delivered while the tab was away, **Re-check** did nothing. It now reads
  the message's own record, shows "Checking delivery…" and then the time it
  checked, and the notice is one line that goes once nothing is owed
  ([#2611]).
- **Pasting a long multilingual text no longer stalls the browser.** The
  composer turns off the browser's spellcheck, where Chromium stalled on
  such a paste ([#2615]).
- **A stage whose agent is alive is never parked as lost.** When a stage's
  first message took long to arrive under load, the stage could be parked
  although its agent was working; its late report is now accepted
  ([#2606]).
- **A stage whose commit a hook refuses fixes its own files once.** When the
  repository's pre-commit hook refuses a passed stage's commit (whitespace,
  privacy or lint), the stage's agent gets the hook's output and one chance
  to repair its files before the lane parks ([#2599]).
- **A decided prototype round retires the older ones.** Once you decide a
  later round, earlier undecided rounds of the same task no longer wait on
  you; they read "superseded by round N" and can still be decided by hand
  ([#2608]).
- **The Updates dialog shows its first state at once.** It opens with the
  installation, both revisions and both processes; the work a restart would
  land on follows when it has been read, and unknown work never shows as 0.
  A failed read says why and keeps retrying, and the "N commits behind"
  badge goes once both processes serve the new version ([#2598]).
- **Updating finishes cleanly.** A release step that had finished is no
  longer reported as interrupted while its output was still being read
  ([#2664]), and the release build no longer runs out of memory in its
  TypeScript check ([#2646]).
- **A deploy or restart accepts a healthy install with a large board.** The
  health check refused an install whose task list was larger than 4 MiB; it
  now asks for a bounded answer ([#2678]).
- **`deployment_status` lists a checkout install's deployments again**, a
  page at a time ([#2600]).
- **Delegatus answers during a slow startup.** While the runtime host opens
  a large journal at startup, the web address keeps answering, and later
  starts skip the one-time migration ([#2462]).
- **The terminal starts reliably on Windows.** It could stall after both
  services were healthy when Windows briefly locked the launcher's record
  ([#2680]).
- **Dictation setup installs versions that work.** A fresh install of local
  dictation could pick a PyAV release that failed every transcription.
  `scripts/setup-whisper.sh` now installs a pinned set of versions and
  transcribes one second of audio before it reports ready ([#2651]).

### Security
- Three dependencies were updated for published security advisories:
  `@modelcontextprotocol/sdk` to 1.31.0 (GHSA-6qxp-vccf-f47h), `sharp` to
  0.35.5 (GHSA-wq5f-xc86-pv6w) and Next.js to 16.3.8
  (GHSA-cjq9-62q9-8jv4). Delegatus's own fix to Next.js's client manifest
  carries over to 16.3.8 unchanged.

### Maintainer notes
- Main and release-tag image builds run in a publication slot of their own,
  so they no longer queue behind pull request builds; at most one pull
  request build and one publication build run at once ([#2560]).
- The oversized replay envelope test in `codexAppServerHost.test.ts` is back
  on the default timeout, which fails it if the slow scan returns ([#2569]).
- Both gate scripts, `scripts/gate-slot.sh` and the installed
  `/var/tmp/llv-gate`, count against one set of machine slots, and the
  merger runs its gates through `scripts/gate-slot.sh` ([#2574]).
- Every deadline a web-side caller puts on a runtime request comes from
  `src/lib/runtime/deadlines.ts`, and `deadlines.test.ts` fails on a literal
  deadline anywhere else ([#2590]).
- Test subprocesses are owned from the moment they spawn, and Linux test
  runners run in private systemd services that contain every descendant
  through timeout and cancellation ([#2568]).
- Pre-push runs the native Codex tests that do not depend on the Codex
  version once and the engine tests once per supported version, and every
  step ends by the publication's deadline ([#2605]).
- In the kanban and conversation browser drivers, a case that times out
  fails alone and closes its own browsers ([#2592]).
- The merger lands a batch when only main is red, skips detectors from pull
  requests outside the batch, defers only the pull request whose reviewed
  test went stale, and compares merge resolutions with main file by file
  ([#2587], [#2610], [#2623]).
- Release builds type-check with `tsconfig.production.json` and give the
  TypeScript check a 6 GiB heap floor ([#2646]).
- New tests pin authenticated web restarts, an operator-parked lane staying
  quiet, and bound-project admission without runner timing ([#2652],
  [#2635], [#2669]).
- An investigation of the Viewer's memory use found registry rows that a
  full reload keeps after they were deleted elsewhere; the reported
  footprint stays unattributed ([#2529]).

## [1.10.0] — 2026-10-06

### Added
- **Shared memory between Claude and Codex agents.** Agents can query what
  either engine learned with the new `search_memory` tool and open a hit by
  its id. The index covers Claude project memory, the Codex memory registry
  and summaries, global instructions and installed single-fact skills; it is
  private, rebuilt on the scan cadence, redacts secrets before storing them
  and leaves the engines' own memory stores read-only. With **Shared memory
  for this project** switched on in Settings, each message you send in a
  Claude or Codex conversation that Delegatus launched also carries the
  memories selected as relevant to it: only matches with confidence 0.70 or
  higher, at most 15 offers and 10 000 characters. Messages written by
  agents and machines receive none. Selection needs an OpenRouter key and
  shares the Asks-you monthly cap. Settings says why injection is not
  running (no key, the cap reached, a release that does not own traffic, the
  project switch off) and shows the month's counts: decisions made, turns
  that received memory, prepared offers, empty selections, skipped turns,
  failures and spend. One field in Settings enters or replaces the
  OpenRouter key that Asks-you and memory share, kept in an owner-only file
  ([#2411], [#2417], [#2475], [#2490], [#2536]).
- **A task says whether it is moving, waiting or stopped.** The board
  columns now read Inbox, In progress, Waiting and Done. Under its title
  every card, collapsed ones included, has a state line that tells live
  work from a declared wait and from a task that has stopped, on a desktop
  and on a phone. The status menu sets a waiting reason (your decision,
  another task, a pull request, an issue, a free worker, resources, a usage
  limit, postponed, an outside dependency), and undo restores the reason
  with its age. A card that was blocked without a reason reads "Stopped, no
  reason given". Cards order themselves by the same reading, with stopped
  tasks under a divider ([#2419]).
- **A status note on each task card.** A card carries one replaceable note
  of up to 280 characters that says why the task is where it is and what is
  happening now, shown as a two-line preview with its age and in full on
  the opened task. Agents write it through `update_task` with `note`, and a
  pipeline that parks writes one for a decision, a failure, a spent budget
  or a blocked publication, without replacing a newer note ([#2445]).
- **Ask on a task card points the orchestrator at that task.** A small
  **Ask** button on a card, and on the phone's task screen beside
  **+ Agent**, puts the task above the orchestrator's composer as a chip.
  Several chips can stack, × removes one, and a click on a chip's title
  opens the task. The message you send carries each task to the
  orchestrator, and the sent row keeps the chips ([#2420]).
- **The needs-you filter dims every card that does not wait on you.** The
  funnel and the F key now fade the cards with nothing for you, on the
  project board, the Overview and the phone board, with no change in
  layout. Hover, focus and an open reader bring a card back. The phone's
  attention sheet has its own funnel, and the filter turns itself off when
  the last item clears ([#2402]).
- **A merger role lands reviewed pull requests as one batch.** One merger
  lane takes several reviewed pull requests, each bound to its reviewed
  head, and lands the unchanged patches through one batch pull request with
  one commit per original. A failing gate is attributed to the pull request
  that caused it, and a conflict resolution returns for independent review
  before a later batch. `docs/merge-batch.md` holds the procedure
  ([#2451]).
- **Agents write to GitHub as the Delegatus GitHub App in declared
  repositories.** For a repository listed in `forge-app-repositories.json`
  in the state directory, a push, a pull request creation or edit, a merge
  and a branch update made by a launched agent or by the pipeline engine go
  out as the App, with a short-lived token scoped to that repository. When
  the App credential is missing or refused, the write stops with a message
  that starts "Delegatus refused this GitHub write" and nothing is sent.
  The rule is off until a repository is declared, and every other
  repository is unchanged. An agent is also refused when it amends or
  replaces a commit that another identity authored ([#2485]).
- **Launched agents commit with a public-safe Git identity.** Agent and
  controller commits use the Delegatus machine identity in place of a
  personal one from Git config, so a pipeline's work passes a publication
  gate. `DELEGATUS_PUBLICATION_NAME` and `DELEGATUS_PUBLICATION_EMAIL` set
  another identity; an invalid setting refuses the launch ([#2412],
  [#2432]).
- **Each agent runs under its own memory ceiling.** One runaway tool used
  to take Delegatus and every hosted agent down with it. On a supported
  Linux user-service install each agent now runs in its own systemd scope
  with a memory limit and no swap, inside a shared agent budget that leaves
  at least 4 GiB for Delegatus and the OS. Docker and macOS use a watchdog
  that samples every two seconds; native Windows leaves isolation off. A
  kill raises a **Needs you** item naming the stage and the limit, and a
  stage killed for memory retries once after memory recovers, in the same
  worktree. `DELEGATUS_AGENT_MEMORY`, `DELEGATUS_AGENT_MEMORY_MAX` and
  `DELEGATUS_AGENT_MEMORY_RESERVE` tune it, and the README lists the
  drop-in an existing user service needs ([#2418]).
- **Connect Celestia with one button.** The external relay section opens
  with a **Connect Celestia** button that starts pairing against the
  built-in address and opens the service's verify page, so nobody types a
  relay address ([#2400]).
- **A reply to a Telegram report reaches the project's orchestrator.** When
  the installation's owner replies to a report in Telegram, the text or
  caption goes to that project's orchestrator, labelled as coming from
  Telegram. Other members, bots, edits and forwards issue nothing, and
  unsupported media produces a short notice ([#2477]).
- **Orchestrators of different projects can message each other.** A
  project's designated orchestrator can relay text to another project's
  orchestrator with `send_message_to_orchestrator`. The receiver sees the
  sending project and conversation, recorded as agent authorship. Workers
  and rotated-out seats stay refused ([#2406]).
- **Open agent on every pipeline stage.** A stage offers **Open agent** for
  its latest conversation in every state, on a desktop and on a phone, also
  while the transcript is missing from the current scan. A parked stage
  shows its report summary above retry and skip, and a phone stage row
  lists its earlier attempts ([#2442]).
- **Update in the dialog replaces the whole install.** **Update** now
  restarts every part of Delegatus on the new release, for a git checkout
  and for a package install alike, and brings the previous release back if
  the new one fails to start. An install started by hand, or by an older
  version, gets the one command or restart it needs shown in the dialog,
  and after that it updates from the dialog again. An agent's
  `deploy_exact_sha` updates a checkout the same way ([#2495]).
- **A busy install lets running work finish before an automatic update.**
  New autonomous work waits while the agents and stages already running
  finish, and that wait carries on across a restart or a rollback. After six
  hours the dialog names what is still running and offers **Deploy now** or
  **Keep waiting** ([#2430]).
- **Step between your own messages.** A row between the conversation and
  the composer has **Previous mine**, **Next mine** and a count such as
  "Your message 3 of 12"; Alt+Up and Alt+Down do the same in the focused
  pane. A step lands on a message you typed or dictated and passes over
  wakes, agent notices, relays and attachment-only rows. The count shows a
  + while older history is still unloaded, and a step back past the loaded
  part loads it. The row takes 37 px of the feed on a desktop and 45 px on
  a phone, where it also holds the way-back control. On a team installation
  another member's message counts as yours ([#2524]).

### Changed
- **A task card is dragged by any part of it, and the drag keeps up with the
  pointer.** On a desktop a press anywhere on the card, the title, the
  description, a conversation tile or the pipeline block included, starts a drag
  after 8 px; a press that moves less is the click it always was, and the click
  after a drag is swallowed. On a phone, hold a task card for 0.35 s and it lifts
  with a dock of the four columns at the bottom: let go over one to move the task,
  let go in place for the card menu. The card now follows the pointer by transform
  alone, and the board's live animations pause while it is held ([#2421]).
- **A column widens after one second, and cards slide into place.** A
  pointer that stays over a status column for 1000 ms widens it; a crossing
  of the gap shorter than 150 ms pauses the count. Columns and cards move
  and resize in one 240 ms transition ([#2453]).
- **The seat tick panel shows status first and saves with one button.** The
  panel opens on the state of wakes and of board maintenance: schedule,
  last check, last and next run and the one blocker. One **Save** stores
  every setting, and the maintainer's model and effort are chosen in the
  panel. Maintenance pauses while the project's wakes are off. The panel's
  text now reaches the orchestrator on every wake as **Operator
  instructions for every wake** ([#2396], [#2410]).
- **New role defaults.** A fresh install, and a reset of the role mapping,
  use GPT-6.1 Sol for the builder, reviewer, verifier, prod-auditor and
  deployer, GPT-6 Luna for the cleaner, and Opus at extra-high effort for
  the architect. A row left on its shipped extra-high effort no longer
  shows the invitation to lower it. Saved mappings are unchanged ([#2405]).
- **Conversation search for agents ranks and widens.** `search_transcripts`
  returns six ranked conversations by default, each with up to three linked
  fragments and the query terms it matched and missed. It finds terms
  spread over several messages, English, Russian and Ukrainian word forms,
  and a project by its name or path. When the first pass has no strong
  match, a second pass also matches the parts of a compound term near each
  other and an identifier by its prefix, and marks such a match with `~`
  ([#2397], [#2506]).
- **Delegatus tools answer agents faster and with less text.** Pipeline and
  resource reads are compact by default, with detail on request; a first
  `resources` or `agent_activity` call answers inside a second; retry, skip
  and publication requests acknowledge at once and run their Git and forge
  checks afterwards; a failing search index returns one bounded answer in
  place of eleven reconnect attempts ([#2455], [#2458], [#2478], [#2526]).
- **A task card folds conversations from outside the board into Past
  attempts.** Helper and seat conversations linked to a task used to draw
  one "Conversation not loaded on this board" row each, about sixty on one
  real card. They now fold into the one **Past attempts** line ([#2466]).
- **Phone conversation: nothing under the header.** The pinned message and
  the background tasks moved into the ⋯ menu, each as its own sheet, and
  read-aloud stays beside each message. The report button is back in the
  bar whenever attention items show ([#2469]).
- **A linked install stops exporting tasks that left the board.** A task
  more than three days in Done is no longer sent to the other machine; both
  installs keep what they have ([#2372]).
- **`spawn_agent` refuses a task from another project.** An explicit
  `taskId` has to belong to the project of the launch folder. The error
  names both projects ([#2408]).

### Fixed
- **Replies and first messages stay in the conversation.** A finished reply
  could vanish between completion and its transcript echo, and a new
  agent's first message could show as raw JSON, a duplicate or an empty
  frame. Replies now stay visible through completion and reconnect, a
  first message is one normal row from the first paint, and a
  record-processing failure appears as an alert ([#2415], [#2481]).
- **Launching an agent no longer shifts the page.** A draft without a task
  is drawn at the top of In progress, where its launch puts it, the card
  replaces the draft in one swap, and the launched reader keeps the draft's
  height. While you read another agent in In progress, the draft stays in
  Inbox so it pushes nothing out of view, and the launched card takes its
  place below the one you read. On a phone the screen stays on the launched
  agent from send to transcript, and Back leaves it in one tap ([#2428],
  [#2431]).
- **A new agent's first frame is already correct.** The composer shows the
  chosen model, effort and speed from the first frame of a launch instead
  of the lowest tier that then jumps, and a launch sent with its first
  prompt titles its card with that prompt until the agent's own title
  replaces it. The model row reads "model" instead of "reasoning", and the
  `haiku` alias reads "Haiku 4.5" like the resolved id after a reload.
  Markdown lists written with `-`, `*` or `+` draw as bullet rows with a
  hanging indent, in finished and streaming replies alike ([#2431]).
- **Long conversations load their history without jumps.** Reaching the
  start of a long conversation no longer re-renders the whole feed on every
  older page, a link to a conversation opens without refetching the
  catalog, and on a phone the message under your eye stays put while older
  history and late images load ([#2373], [#2448]).
- **The board follows what agents do.** A finished turn clears "working" on
  the card, the count and the phone without a reload; a new agent appears
  on an open board within the scan interval, also after the board caught up
  from a snapshot; a catalog update redraws only the cards that changed;
  and an idle board no longer downloads the same snapshot again and again
  ([#2407], [#2436], [#2443], [#2447], [#2491]).
- **The orchestrator's composer grows with a long draft.** In a compact
  orchestrator bar the field stayed at two rows whatever the draft held. It
  now grows with the text and leaves the transcript readable ([#2533]).
- **Ask in parallel works when the orchestrator is idle.** When the server
  finds the orchestrator idle, the composer sends the draft as an ordinary
  message and confirms "Seat idle — sent directly."; a failure keeps the
  draft ([#2472]).
- **Fork and account switch copy the agent's usual private history.** The
  project and session folders an agent provider creates with group-write
  access, and Codex transcripts written group-writable, made a fork or an
  account switch refuse with an unsafe-root or unsafe-source error. Such
  history is now accepted when an owner-only parent folder keeps other users
  out; peer-accessible, foreign-owned, linked and world-writable history is
  still refused, and the copy is stored owner-only ([#2472]).
- **An idle Codex conversation no longer waits forever for its account
  switch.** When the transcript's modification time carried a fraction of a
  millisecond, the recorded observation fell just short of the file, and
  the switch stayed on "requested" although nothing had changed. The
  observation now covers the file it read ([#2550]).
- **A late delivery confirmation clears the "unknown outcome" notice.** A
  message confirmed after its delivery timeout left the composer on an
  unknown outcome, also after a restart. The status now reconciles against
  what the recipient recorded, without sending the message again; **Add to
  context** recovers an unanswered request the same way; and a message
  queued behind a running turn survives an account switch ([#2454],
  [#2494], [#2531]).
- **Creating an orchestrator waits out a busy account store.** A creation
  that met another account write answered "the result of the last attempt
  is unknown" and could stay on "Creating the orchestrator…". It now waits
  up to ten seconds and settles on its own ([#2513]).
- **Account operations wait out a short holder.** A launch refusal, a
  deputy command, a Telegram withdrawal or an account selection that met
  another account write failed at once with a busy error. Such a write now
  waits up to 25 ms for a holder in another process and queues for up to
  two seconds behind one in its own; seat creation and rotation replay the
  same request. A refused launch answers only after its refusal is stored,
  and contention that outlasts the wait returns a retryable error
  ([#2535]).
- **The linked-installations address check passes behind a correct proxy.**
  A proxy that drops the port from `Host`, or writes the default one, no
  longer fails **Check this address**, and a failed check lists the headers
  the server saw and the line to change ([#2522]).
- **Linked-install sync repairs lost titles and shows its state.** Tasks
  that arrived as "Untitled task" are repaired from the owning machine, and
  each link shows waiting, the time of its last successful sync and its
  errors, incoming and outgoing ([#2372]).
- **A full disk no longer needs a restart.** State leases recover after a
  disk-full failure while their owners keep running, the board shows a
  storage alert on a desktop and a phone while writes fail, and one record
  written by a newer build no longer makes a whole registry unreadable
  ([#2416], [#2468]).
- **On a phone, Reopen brings a closed card back.** The receipt's Reopen
  flashed the card and left it hidden; the card now returns to its place
  and stays after the next refresh. The microphone hint names the device
  setting when the browser asks for permission again ([#2505], [#2527]).
- **Pipelines recover on their own in more cases.** A stage whose report
  was recorded, a usage limit, a transient sign-in failure, a silent host
  death and a Delegatus restart no longer park a lane: the stage continues in
  its conversation or relaunches in the same worktree with its uncommitted
  work, once per boot. A stage that keeps working after its turn ended
  keeps its host. A fix stage that finds another issue in its own review
  goes on to independent review ([#2441], [#2446], [#2449], [#2507]).
- **Publication of a passed stage is more robust.** A stage that changed
  nothing publishes whatever main looks like; a refused publication retries
  after 1, 5 and 15 minutes and then parks with the cause on its first
  line. A lane keeps its delivery claim through a park, recovers a
  publication that parked mid-way, starts a successor lane from the
  published head, provisions when another worktree holds the pull request
  branch, accepts a builder's rebase that keeps the accepted work, and
  adopts commits a stage made on a branch of its own ([#2409], [#2423],
  [#2426], [#2427], [#2470], [#2499], [#2509]).
- **Pipeline decisions and edits.** A review that stopped on a spent budget
  with findings can be resumed with a stated number of extra rounds; the
  current orchestrator can answer a decision its predecessor's lane parked
  on; adding a stage keeps the edges you supplied; a draft without stages
  can be closed; and a stage output larger than a message is handed to the
  next stage as a file ([#2422], [#2425], [#2463], [#2492], [#2528]).
- **Agent hosts start, resume and end cleanly.** Concurrent retries of a
  launch share one delivery, and a kill ends a launch host that was never
  adopted. Finished stage hosts and orphaned tool processes release their
  memory. A worker resumed after Delegatus restarts during an update gets
  its recorded access back, a Claude stage in a worktree behind a symlink finds
  its transcript, and an account switch never starts while the host is
  inside a turn ([#2440], [#2465], [#2476], [#2484], [#2520]).
- **A Codex agent launched without sub-agents cannot start native ones.**
  Codex could still enable its own sub-agent tools from model metadata. The
  permission is now enforced on every launch path ([#2534]).
- **Orchestrator wakes carry the current board.** A wake no longer spends
  its five items on unchanged pull requests or lists a pipeline that has
  closed, a Claude wake confirmed late is settled under its original key,
  and a Codex orchestrator keeps receiving wakes after its start-up grace.
  A rotated seat and a pipeline reviewer stay on the task card their work
  already has ([#2434], [#2438], [#2444], [#2483], [#2486]).
- **A token-protected install keeps its web interface after an update.**
  The restart probe asked for the page without the access key, got a 401
  and stopped both the new and the previous web process. Both probes now
  carry the access key ([#2474]).
- **The page says when Delegatus is restarting.** While the web interface
  is down, for example during an update, the browser used to get a
  dropped connection with no answer. It now gets an error page (HTTP 503)
  that names the release being started. Delegatus starts quickly again
  after a long history of agent activity, and a message an agent sends
  during a restart goes through once it is back ([#2433], [#2437],
  [#2487]).
- **Updating from an older version can go back if it fails.** When an
  older version had already switched only the web interface to a new
  release, the first update from the dialog now remembers the release that
  was running before. If either part fails to start, both go back to that
  release, and a release that cannot load is refused before anything
  restarts ([#2495]).
- **Deploy now works while agents are busy.** An agent that was already
  running when you chose **Deploy now** no longer stops the update just by
  writing to its log; an agent or a stage that starts at that moment still
  holds it. When the update is held, it keeps your choice, the list of
  work it waits for and the time already waited ([#2495]).
- **An automatic update waits only for turns that are really running.**
  The drain counted turns whose host had died, conversations that were gone
  and ones it could not resolve, 93 on one installation against 3 live
  ones, and refused every new launch for hours. The drain and
  `agent_activity` with `liveOnly` now share one reading of liveness, a
  turn abandoned by a dead host is closed within about a minute, and an
  owner that cannot be resolved stops blocking after five minutes. A
  reviewer round, a launch that has no transcript yet and a fixing
  implementer still hold the update, and a refused launch names the counts
  of live turns and stages ([#2532]).

### Security
- Two dependencies were updated for published security advisories:
  `proxy-addr` to 2.0.8 (GHSA-jqcg-44mw-7w3h) and `source-map-js` to 1.2.2
  (GHSA-68fv-2mgg-jv7q).
- The `braces` dependency is patched against its published advisory until
  an upstream release fixes it ([#2495], [#2496]).

### Maintainer notes
- The local hooks now compare with the merge base: touched tests run one
  file per process on the head and on the base, and only new failures block
  a push; pre-existing, fixed and flaky results are listed by name.
  Changed-file ESLint blocks only errors the change adds. Baseline results
  are cached by commit ([#2452], [#2493], [#2501], [#2504], [#2508]).
- A pull request builds the Docker image only when the image's inputs
  change, with 45 minutes for a pull request and 360 for a release build,
  so required checks no longer queue behind image builds ([#2450],
  [#2452], [#2482]).
- The privacy gate has a per-value `exactOnly` policy and no longer reads
  systemd unit names or numeric package versions as email addresses. It
  admits the approved public relay address, and its self-tests fit the
  hosted time budget ([#2398], [#2414], [#2429], [#2456], [#2457],
  [#2464], [#2471], [#2479], [#2498], [#2500], [#2503]).
- Test repairs: an inventory of every test file run in isolation, the
  races behind four intermittent files removed, a build break on main
  restored, and regression cases for Viewer hydration and for Claude
  account switching through the MCP entry point. Two startup recovery
  tests follow the delivery-queue retry deadline and the project recorded
  on a continuation. The orchestrator's handoff directives fit their byte
  budget again ([#2435], [#2439], [#2473], [#2480], [#2488], [#2489],
  [#2510], [#2550]).
- The landing copy says that Delegatus is free, open source and runs the
  official CLIs on your machine with your logins. The landing Worker serves
  a private page of install statistics behind Cloudflare Access ([#2389],
  [#2399], [#2413]).
- A checkout deploy has a committed procedure. `scripts/deploy-checkout.py`
  takes an explicit private plan, runs the approved switch in a separate
  user unit and records its verdict from the final serving state: the
  launcher, Viewer and runtime host releases, every health sample and what
  became of each protected stage. An old process that disappears during the
  restart no longer reads as a failed deploy. `docs/deploy-checkout.md`
  describes the plan and where the verdicts are kept, and the deployer role
  names the procedure ([#2546]).
- The host deploy command `scripts/rebuild.sh` authenticates on team
  installations: it uses the existing controller credential for admission
  and status polling, connects only to a validated loopback address,
  refuses redirects, and keeps credentials out of arguments and output.
  Receipt replay and deployment exit codes are preserved ([#2495]).
- The `braces` patch is the runtime mitigation from upstream tree
  `28d440b5dd449dbf1fe6f3506cf94ecca4d02660`, with nesting, AST and
  parent-cycle regressions in the release gates. Its locally fixed advisory
  metadata expires on 2026-10-10; [#2496] tracks removal after an upstream
  release ([#2495]).
- The macOS newcomer fixture and the hermetic MCP fixtures copy the published
  `bin` directory, platform identity and launcher helpers included, so the
  Bun-only MCP startup checks cover new launcher imports on their own
  ([#2495]).

## [1.9.0] — 2026-10-01

### Added
- **Board maintenance on the seat tick.** The seat tick panel (the popover
  on a desktop, the sheet on a phone) has a **Board maintenance** group with
  a switch and an interval in hours, from 1 to 168. It is off by default and
  runs every 3 hours once switched on. Each run starts one maintainer agent
  for the project, on its own task card, that reads the previous run's
  summary and log, checks transcripts, branches and stage attempts, and then
  updates statuses and blocked reasons on the board. It never edits files in
  a repository, never deletes or hides your task details, and cannot mark
  done a task that has an open pipeline or a live agent. A run that
  succeeds summarizes its card, marks it done and hides it, and archives its
  conversation. A failed run leaves a blocked card. The group shows the last
  run, its result, the next run and a link to the run's card, and a run
  waits while a deployment is running. The same settings are available to
  agents through `seat_tick_settings`, which now also returns the last and
  live run, the next-run estimate and the run history ([#2384]).
- **Each tool call shows the context tokens it added.** Next to a call's
  duration the feed now prints how many context tokens the call's result
  added, such as `352ms · 12.4k`, for Claude and Codex, on tool lines, rows
  inside a group, the phone's run rows, the group header and the MCP call
  card. The number is the growth in the provider's prompt size, or an
  estimate marked `~` when no measurement is possible, and a call that is
  still running shows nothing. Four bands set the colour: under 1 000 is
  quiet, 1 000 to 9 999 amber, 10 000 to 19 999 orange and 20 000 and above
  semibold red. The hover text says whether the value was measured, shared
  between parallel calls or estimated ([#2383]).
- **A linked task shows its pipeline and where it is managed.** A task that
  runs on a linked install now shows its pipeline on the card here: the
  stages in the owner's order, each stage's state, the loop counters and the
  current stage. The card has a tinted border and a "Managed on" chip with
  the machine's name where **+ Agent** was. Only identifiers and states
  cross the link, never prompts, findings, paths or conversation ids, and an
  install on an earlier release keeps syncing and shows the card without a
  pipeline ([#2377]).
- **A clear message when no agent CLI is installed.** The start output now
  says how to install Claude Code and Codex when neither is found, and the
  setup guide's account connection finds the Codex CLI inside the macOS
  Codex app bundle, as agent launches do. The landing prompts check and
  install the chosen CLI and register the MCP server with absolute paths,
  and the Delegatus package entrypoints run on Bun alone, without `node` on
  `PATH`. `docs/macos-newcomer.md` holds the manual checklist ([#2376]).
- **Anonymous install ping, on by default.** Once per UTC day the production
  Viewer sends delegatus.org a random id made for this purpose, the
  version, the OS, the architecture and the install kind (`packaged`,
  `checkout` or `docker`). It sends no path, host or user name, project,
  account, engine or usage figure, and the landing Worker stores the five
  values with the country Cloudflare reports, and no IP address. The first
  start shows a notice in the product and in the start output. Turn it off
  in **Settings → Anonymous install ping**, with `DELEGATUS_TELEMETRY=0`
  or with `DO_NOT_TRACK=1`; the two variables win over the setting. Tests,
  builds, development servers and CI send nothing ([#2382]).

### Fixed
- **Scrolling a fully expanded conversation on the board is smooth.** After
  **show earlier** had loaded the whole history of a long conversation, each
  scroll frame measured every answer in the feed to decide which one the
  speak button reads, and the board frame resized itself in container units
  on every frame. The measure now looks only at answers on screen, the board
  frame no longer re-resolves its size on scroll, and the reading anchor
  uses a bisection. In a trace of one 451-row conversation, 43% of the
  frames moved the scroll before and 99% do now. History and what **show
  earlier** loads are unchanged ([#2388]).
- **Reports from a project without a name no longer fail.** A report filed
  with `bridge_report` from a project known only by its key failed while the
  report header was built on the server. The header now reads "Unnamed
  project" or "Проєкт без назви". Named projects are unchanged ([#2387]).
- **Landing demos on a phone stay inside a phone frame.** An expanded phone
  demo used to switch to an unscaled, edge-to-edge viewport. It now keeps its
  390 px viewport and scales the whole frame to the available width and
  height, with a rounded border, in portrait and landscape, and it refits
  when the visible area shrinks ([#2385]).

### Maintainer notes
- The privacy inspection jobs cache their media tools (apt indexes and
  `.deb` archives) per runner image, install them offline and bound retries,
  so a slow package mirror no longer fails the privacy checks ([#2380]).
- A new workflow, `macos-newcomer`, installs Bun and the packed package on a
  clean macOS runner, starts the real package and checks the launcher message
  and the setup API with no CLI, with each engine's stub and with a Codex
  app-bundle stub. It runs manually, on relevant pull requests and on release
  tags ([#2376]).

## [1.8.0] — 2026-09-30

### Added
- **Read aloud starts at once with Soniox.** The speaker button in a
  conversation header reads the answer in view. The first sentence is
  requested alone and plays as soon as its audio arrives, and the later
  sentences are fetched a few at a time behind it. In our browser
  measurement of one 329-character answer the sound began after a median
  of 0.5 seconds, where the previous path took a median of 18 seconds. The
  header button and each answer's own button share one **Stop**, which
  works while the audio is still loading and after the feed has scrolled or
  grown. OpenAI and ElevenLabs speech play as before ([#2366]).
- **A Context toggle in the Codex composer.** A Codex conversation's
  composer can send its draft into the running turn as context. In Auto the
  toggle follows the turn: it switches on after the turn has been running
  for 0.4 seconds, off 2.5 seconds after it ends, and waits for 1.5 seconds
  without typing. A press overrides Auto for that card. The sent words show
  at once as a pending row that settles against the transcript. A refused
  context message offers **Edit** and is never sent again by itself, an
  unanswered one offers **Check status**, and while the runtime is offline
  the send is refused with its reason and the draft stays in the box. A
  host that has not advertised context injection keeps the toggle and says
  why when you tap it.
- **Codex service tier per launch, per stage and per role.** `spawn_agent`,
  the stages of `create_pipeline`, `pipeline_action` `override-stage` and
  the role table accept a `serviceTier`. The tier is checked against the
  chosen account's model catalog before the launch. An explicit tier that no
  account offers is refused with the offered tiers named, and a role's
  default tier falls back to the standard one with the fallback shown. The
  tier stays with the agent through resume, restart and reconfiguration.
  The existing `fast` option still means the `priority` tier, and the
  runtime pill names a tier other than standard. Your Codex
  `config.toml` is left alone.
- **Agents can read and change the role mapping.** The new `role_presets`
  tool returns each role's engine, model and effort, the shipped values,
  the valid model and effort choices, and the registry revision. The
  orchestrator seat and your own session can write with the same patch the
  Settings agent mapping uses. A model or effort outside the launch
  catalogue is refused with every violation listed and nothing written, a
  stale `expectedRevision` is refused with the current registry, and every
  write is recorded in `role-presets-audit.jsonl` beside `role-presets.json`
  ([#2348]).
- **Agents can switch automatic updates.** The new `auto_updates` tool
  returns the state the Update dialog shows. The orchestrator seat of the
  Delegatus project, or your own session, can turn the switch on or off. It
  is the dialog's switch, so the dialog, its "turned off because" line and
  the update controller all see the change. Other callers are refused
  before anything is asked of the Viewer, and enabling is refused where
  automatic updates are unavailable. The dialog's history now lists each
  switch with who made it and when ([#2360]).
- **The landing page counts four anonymous actions and says so.** The
  footer, in English and Ukrainian, now discloses the site analytics. The
  page records that a visitor copied the prompt, copied the
  `bunx delegatus-cli` command, started the demo or opened it full screen,
  together with the page language, the agent for a prompt copy and the country Cloudflare
  reports. It sets no cookie and stores no visitor id or IP address, and the
  copy and fullscreen controls work when analytics is unavailable ([#2365]).
- **For maintainers: usage metrics from one command.**
  `scripts/usage-metrics.ts` reads npm daily downloads and version splits, GitHub views, unique visitors,
  referrers and stars, and sampled Cloudflare visits to the landing page.
  `--line` prints the Ukrainian daily message. Every run appends a snapshot
  without credentials to a local history file, `--history` moves it, and a
  source that fails is named while the rest still print ([#2368]).

### Changed
- **Linked boards keep fresh state and the local band limit.** A link's
  freshness, cursors and sync queue now live in one place across the web
  app's bundles, so a linked board no longer looks frozen and two syncs of
  one link no longer run at once. A task that arrives from a linked install carries the sender's shown or hidden
  membership. A done task with no membership arrives hidden, and arrivals
  past the 300-band limit stay hidden, so linking a project with a long
  history no longer floods the board. Done tasks that had already arrived
  are hidden once, and a band you restore or hide yourself is kept ([#2359],
  [#2370]).
- **Shared tasks keep their titles.** A project you agreed to share crosses
  with its complete task text where it used to arrive as "Untitled task".
  Tasks that had already arrived with that placeholder are filled in on the
  next sync, and a newer edit of yours wins. Each of the two installs needs
  this release before they exchange tasks again: an install without it
  rejects the new rows and applies none of that page ([#2359]).
- **A narrow task card draws its pipeline stages as one vertical chain.**
  Under 380 px the stages stand one under another on a rail with no sideways
  arrow, their names wrap in place, and a fail branch such as **Review fix**
  is indented under its reviewer on a dashed elbow. Wider lanes keep their
  row ([#2363]).
- **Completed task bands leave the board after three days.** A task marked
  done drops off the board three days later and stops counting toward the
  project's band limit. It stays in the task list, in search and in
  `get_task`. The seat's own task stays. A new admission or a later decision
  request brings a hidden task back, and a new admission starts its three
  days again.
- **Review budgets default to three rounds.** Pipeline fail edges, flows,
  workflows, converted review loops, the embedded review flow and the board
  all start at three review rounds. A higher number applies only when it is
  set explicitly, and values already stored stay as they are. The
  orchestrator mandate now picks the rounds by risk: one for low, two for
  normal, three for high, more only on request.
- **Builder fallbacks land on GPT-6.1-Sol.** When a role moves from Claude
  to Codex, Sonnet (`sonnet` and `claude-sonnet-5-5`) now lands on GPT-6.1
  Sol instead of GPT-6 Sol, and the `builder:frontend-fixes` and
  `builder:docs-fixes` rows use GPT-6.1 Sol at high effort. Your saved role
  rows do not change ([#2347]).
- **Messages from agents steer an active Codex turn.** A message from an
  agent or a seat to a Codex agent in the middle of a turn now steers that
  turn, or queues, and falls back to a durable delivery under the same
  operation if the steer cannot be made.
- **The orchestrator seat panel is quieter.** Launch chips, MCP task rows
  and shell rows are one line each, with the full text in a tooltip.
  Launch-recovery bookkeeping no longer shows as raw JSON, the runtime pill
  follows the seat's own launch profile, the mandate shows as a collapsed
  **Mandate** card, and Claude ToolSearch rows are dropped from the feed.
  A structured runtime pill drops a stale draft so that a send carries the
  model the pill names.

### Fixed
- **Next.js 16.3.6 security update.** Delegatus moves from Next.js 16.3.3 to
  16.3.6, which closes the remote code execution advisory in `next/og`
  `ImageResponse` (GHSA-vcvr-r3jv-pc5j) that affected 16.2.0 up to 16.3.5.
- **A message to an agent arrives once or fails with its reason.** A
  message to a finished or idle agent is delivered once within a bounded
  wait or ends in a failure that names its cause. A finished flow reviewer
  no longer holds its launch marker, so the next message resumes it. A
  resume that cannot publish its host is settled failed within 60 seconds.
  A structured launch that meets a runtime-host handover retries for up to
  30 seconds where it gave up after three attempts. A held message whose
  delivery cannot start is retried and, after 10 minutes, fails with
  "not delivered" and the cause, which makes a resend safe. A `send_message`
  that the Viewer refused before reserving anything reports "not executed"
  with the reason, where it read "outcome unknown". A failure inside the
  registry migration rolls the whole step back ([#2358]).
- **Admitted messages stay pending across a restart, and resend works.** A
  message the runtime had already admitted is read back after a restart
  until its durable receipt arrives, and a delivered receipt overrides a
  stale local "failed". The resend control appears only when its handler is
  there and resends the failed retry the receipt names. A manual status check
  after a failed poll settles the row as delivered without sending it again
  ([#2338]).
- **Transient network and Git failures are retried.** A DNS or connect
  error, a Git ref, index or packed-refs lock held by another Git process
  and a checkout killed by host load are retried with a bounded backoff
  before a lane parks or a deploy fails. This covers a pipeline's base fetch,
  a deploy's mirror fetch and the image build's `docker build --pull` and
  `bun install`. When the retries run out, the park or the error names the
  cause, the host where there is one, and what to do ([#2355]).
- **A healthy promoted release is no longer rolled back for being busy.**
  The wait after promotion restarts each time the new Viewer reports a
  startup phase or adoption count it had not reported, with a 20-minute
  ceiling, and its error says which bound fired. A rollback that fails at
  first keeps the reason for the rollback beside its own error. A Compose
  key the running deployer cannot apply is refused before the image build
  with instructions to deploy a revision that teaches the deployer the key
  first, which `docs/RELEASING.md` now describes ([#2350]).
- **The resource worker no longer creates account stores.** The background
  resource collector used to write account files and `state.sqlite` into
  the state directory when it started. It no longer loads the scanner up
  front, and a state directory holding only the registry stays that way
  ([#2349]).
- **Codex queues survive a cold restart.** When Delegatus adopts an idle
  Codex conversation whose native queue still holds a submitted message,
  it starts that message once after resuming, without adding the input
  again, and keeps the conversation's attention and recorded pauses. A
  queue stranded by an earlier release is recovered from the queue panel,
  which the docs describe.

## [1.7.1] — 2026-09-29

### Added
- **Automatic updates on a managed install.** The Docker install's **Update**
  dialog now has the **Automatic updates** switch too, off by default. It
  needs a readable release target and a GitHub remote. Once a merged pull
  request's checks have all finished green, Delegatus waits for the same
  quiet moment an install run from a clone waits for, then asks the runtime
  host for the same deployment the **Update** button makes, with its health
  check and its rollback. A restart of the web app in the middle does not
  start a second deployment, and the dialog shows the deployment's progress.
  A failed or rolled-back deployment turns the switch off and shows its
  target and reason ([#2326]).
- **Agents can send photos and albums to Telegram.** The new
  `telegram_bot_send_media` tool posts one image, or two to ten as one
  album, to a chat you allowed, with a caption for each image. Files must be
  JPEG or PNG, each up to 10 MB, and are read from the document folders
  described below. Like text messages, the media follows the
  chat allowlist, is signed with the calling conversation, and a repeated
  call with the same request id posts nothing twice ([#2327], [#2340]).
- **Agents can send report files to Telegram.** The new
  `telegram_bot_send_document` tool posts one Markdown, text, log, JSON,
  CSV, HTML, PDF, PNG or JPEG file, up to 20 MB, to a chat you allowed,
  with an optional caption. Files are sent only from the document folders
  you set under **Document folders** in the Telegram panel, `handoff/` in
  your home by default, and never from a dot-folder or the Delegatus state
  folder. A text file that holds a password, a token or a provider key is
  refused before anything is sent. The shown filename may be changed but
  must keep the file's type, and a repeated call with the same request id
  posts nothing twice ([#2340]).
- **GPT-6.1-Sol is a selectable Codex model.** It appears in the model
  menus right after GPT-6-Astra, takes images, and offers the same effort
  levels as GPT-6-Sol, from low to ultra. No default or role preset
  changes ([#2342]).
- **The owner sees every member's activity.** On the **Activity** page the
  owner, or the operator of a single-person install, can filter by member
  or choose **All members**, which adds a per-member breakdown of report
  hours and projects. Two people working in the same hour count as two
  hours. Another member's figures never say "you" or "your", and a member
  whose hours live only on a linked machine reads "Not covered" instead of
  zero. A member who opens a link that names someone else lands on their own
  figures ([#2337]).
- **A launched agent tells you when it finishes a turn.** When an agent
  started through `spawn_agent` ends a turn, the conversation that launched
  it gets one short notice, once per outcome, and it still arrives if the
  runtime host restarts in between. Delegatus records who launched an agent
  itself and ignores a launcher an agent claims. A launcher that has been
  archived or replaced is skipped with the reason, and a notice for a
  retired orchestrator seat goes to its successor. Agents run on the
  tmux fallback send no notice, and `spawn_agent` accepts
  `notifyLauncher: false` to turn it off for one agent ([#2339]).

### Changed
- **The Linked installs dialog walks you through the pairing.** It opens on
  two roles: **This machine accepts a connection** and **This machine
  connects to another**, each with three numbered steps that say which
  machine must reach the other. An address the install cannot check from
  itself is now an amber warning, "Not checked from here", with the address
  to check from the other machine. Problems that block linking stay red.
  The pairing code appears with the saved address, each with a Copy button.
  A failed connection reads as a sentence under the connect form, and the
  dialog lists the connected machines ([#2336]).
- **Claude models follow the Sonnet 5.5 / Opus 5.5 table.** Builders, their
  variants, the cleaner and the verifier run on Claude Sonnet 5.5; the
  orchestrator, architect, reviewer, production auditor and deployer stay
  on Opus. Sonnet may also review or gate a trivial stage, and an install
  that already saved its role rows keeps them ([#2331]).
- **A checkout install can turn on automatic updates.** The launcher of an
  install run from a clone now runs the launcher from the installed release,
  so later launcher changes arrive with each release. If the switch says the
  launcher needs a one-time setup, the dialog names the two commands to run
  in the install's folder before one restart ([#2334]).

### Fixed
- **A stale automatic update no longer blocks the next one.** On a managed
  install, a request the runtime host never accepted stayed saved after main
  moved on. It is now cleared once the host confirms it was never admitted,
  and the newer commit goes through the green and quiet-moment checks
  again. A late failure still turns the switch off with its reason
  ([#2333]).
- **Old Viewer workers stop.** The background worker that keeps account
  migration current used to outlive a Viewer that was killed or replaced by
  a new release, and one was found holding about 480 MiB after two days. It
  now exits with its Viewer, or when the installed release moves on. It also
  no longer keeps a second copy of the registry in memory, which took an
  isolated test from about 1.3 GiB to 0.8 GiB. An idle agent host is no
  longer kept alive for months by an old unfinished spawn record ([#2317]).
- **Review fixes reach the pull request before the next review.** When a
  builder fixed what a review found, the fix could stay only on the local
  branch. The pull request then fell behind the commit that was reviewed,
  and merging stopped because the pull request head had changed. Delegatus
  now publishes each accepted fix before the next stage starts, keeps the
  stage waiting if the push fails, and names the reviewed commit when a
  pull request is behind it ([#2335]).
- **The runtime host lets go of finished connections.** Under the Bun
  version the Docker image runs, the deployment proxy in front of the web
  app kept every connection it had already answered, so they piled up and a
  release handover could wait on them forever. Each connection is now
  closed once its answer is sent, within a second at most ([#2343]).

## [1.7.0] — 2026-09-29

### Added
- **Automatic updates for an install run from a clone.** The **Update**
  dialog has an **Automatic updates** switch, off by default. When it is on
  and a merged pull request's checks have all finished green, Delegatus
  builds that commit and waits for a quiet moment: no agent turn or pipeline
  stage running, nobody using Delegatus for ten minutes, no other update
  in progress and enough free memory. It then moves the web app onto the
  new release first and the runtime host second. While it waits, the
  dialog says what it is waiting for, and after 24 hours it says that too.
  Each process shows the revision
  it runs, and the update history marks which builds and restarts ran by
  themselves. If an automatic restart fails, Delegatus goes back to the
  release before it and turns the switch off with the reason ([#2313]).
- **Agents on a linked install show on your board.** For a project both
  machines share, the other machine's agents appear as a collapsed,
  read-only row: "On *machine*: 3 agents · 1 working", on the card of the
  task they work on, or in the Inbox when they have no task. This works on
  the desktop and on the phone. Only a short title and a state cross over,
  never a transcript, a prompt, a path or an account. If the link stops
  answering, the row says how old it is after 15 minutes, and revoking the
  link removes it. Agents read the same rows through `get_task` and
  `board_snapshot` ([#2305]).
- **An external relay can ask your install questions.** **External relay**
  in the rail menu (the ⋯ sheet on a phone), and an optional **Relay
  service** step in the setup guide, pair this install with a relay service
  that collects questions from its own chats. Your install asks the service
  for work, so nothing outside can reach it. Each question is answered by a
  one-shot agent on your signed-in Claude or Codex account, with no shell,
  no tools and none of your own instruction files. For each paired relay the
  page shows its connection state, its last answer, and the engine, model,
  effort and number of parallel answers it uses ([#2302]).
- **The orchestrator starts with a board report.** Whenever an orchestrator
  takes its seat (a new one, an adopted one, or after a rotation), it gets a
  report on its project's board: decisions waiting on you, tasks ready to
  finish, stuck agents with their last words, what is running, tasks nothing
  works on, cards that look safe to close with the reason, pull requests no
  pipeline carries and, for a GitHub project, open issues ranked by the
  priority recorded on them. The orchestrator checks each item before it
  acts, closes cards one at a time and asks you before anything else. A
  project with nothing to report gets no report ([#2308]).
- **Claude Sonnet 5.5** is in the model lists. The builder for UI work now
  runs on Sonnet 5.5 at high effort, and the orchestrator plans a UI
  pipeline with an Opus stage that writes the brief and an Opus review.
  Other roles keep their models ([#2312]).
- **Each pipeline stage shows its model.** In place of the green status dot,
  a stage draws the model it runs on: a spark for Claude Opus, Sonnet and
  Haiku, a fox for Fable, and a sun, a star, the Earth and the Moon for the
  Codex models Sol, Astra, Terra and Luna. A running stage's figure moves,
  a waiting one is dimmed, and a finished stage wears a small tick, cross or
  bang for passed, failed or needs you. Other models keep their dot. The
  figures stand still when the system asks for reduced motion ([#2311]).

### Changed
- **The next pipeline stage gets the whole brief.** A stage used to pass on
  only the one-line summary of its report. The next stage now receives
  everything the agent wrote before it reported, up to 60 KiB and marked
  when cut. The summary still heads the board's stage row
  ([#2315], [#2320]).
- **Agents get only the API keys Delegatus uses.** Of the variables ending
  in `_API_KEY` in the environment that starts Delegatus, only
  `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
  `ELEVENLABS_API_KEY` and `SONIOX_API_KEY` reach the agents and commands it
  starts. Give an agent any other key through its own configuration
  ([#2318]).

### Removed
- The WakaTime export (`LLV_WAKATIME_ENABLED`) is gone. The setting has no
  effect any more, and the Activity page is unchanged ([#2318]).

### Fixed
- **Pairing works behind Caddy.** An install whose public address sits
  behind Caddy, the Docker install among them, failed every address check
  and **Allow a connection** made no code. The check now passes there. An
  HTTPS address written as an IP no longer fails the check, and an address
  the check cannot confirm still gets a pairing code, unless a local entry
  point trusts callers without the access key ([#2325]).
- **Telegram report topics.** Pasting a group or topic link for a chat the
  bot had not seen yet, or a forum whose topics had changed, now saves the
  destination, and the Reports picker shows the new chat as allowed right
  away. A link Telegram refuses shows Telegram's reason ([#2309], [#2316]).
- An update step whose command disappears or runs past its deadline now
  stops in the running web app, so you can retry it without restarting the
  web app ([#2313]).

## [1.6.0] — 2026-09-28

### Added
- **Linked installs share a board.** Two Delegatus installs, say your laptop
  and a server, can now be paired. **Linked installs** in the rail menu (the
  board's ⋯ menu on a phone) first sets this install's public address. It
  needs HTTPS and the access key, and a self-check says whether the address
  really reaches this machine and whether the proxy in front of it is safe.
  One install then makes a single-use pairing code and the other enters it.
  Nothing is shared until you choose: pick projects one by one (from the
  dialog or the board's ⋯ menu) or share every project, including new ones. A
  project needs a git remote to be shared. Each side shows whether a project
  is linked, shared only here, or only on the other machine, and you can
  revoke or remove the link. For a project both machines share, tasks sync
  both ways: a task created, edited or deleted on one machine appears on the
  other after the next sync, which runs within seconds while a linked board
  is open. Each task belongs to the machine that runs it, and the other
  machine refuses to start agents or pipelines for it. A task's text crosses
  only once someone has named it. Until then it shows as "Untitled task"
  ([#2280], [#2287], [#2298]).
- **Sign-in and team.** One Delegatus can be shared by a team, each person
  signed in as themselves. An owner claims the install from ⋯ → **Team**,
  then invites people with a one-time link that lasts seven days. Other
  devices sign in with a passkey, through the install's Telegram bot, or by
  approval from a device that is already signed in, and the phone QR signs
  the phone in as you. The chat names the sender of each human message. The
  Team page lists the members, what each of them did (messages, answers,
  agents started, tasks changed) and every signed-in device, with sign-out
  and revoke. `delegatus team recover` on the host prints a one-time owner
  link. A failed passkey sign-in or registration says what went wrong and
  what to try next. A Delegatus used by one person is unchanged: no sign-in
  page and no new step ([#2243], [#2264]).
- **Activity per team member.** On a team install, Activity counts each
  member's own hours, and input with no known author is shown as a separate
  count. A linked remote can be told which member's rows to send. Each
  project now counts its own hours, so one clock hour can count for several
  projects you worked on in parallel, and the day's total counts it once.
  Scripts that send through the composer routes no longer count as your
  time. On the phone, ⋯ → Activity opens the page, which now fits the
  screen ([#2224], [#2238], [#2270]).
- **Orchestrator reports go to the Telegram chat you pick, per project.**
  Reports come regularly, in one shape, in your interface language. Every
  finished deploy or pipeline and every unanswered question is reported,
  with a digest when the board moved and nothing was reported. Each
  orchestrator has a **Reports** section in its own row (the seat sheet on
  a phone) with an "Also to Telegram" switch and the group to post to. Only
  a project you turned on posts to Telegram. A group the bot cannot see
  updates for can be added by its id, `@username` or `t.me/` link, and a
  topic link posts into that forum topic. Orchestrators can also use your
  Telegram connector when it is connected ([#2236], [#2237], [#2242],
  [#2249], [#2260], [#2303]).
- **One panel for what waits on you.** The header shows one quiet
  **Waiting** count for every project, in place of the old pill with Next.
  Its panel groups the waiting items by project, with the project on screen
  first. It docks beside the board where there is room and floats otherwise. Each row names the waiting agent's role in that role's
  colour, how long it has waited and why, with **Dismiss** on every row and
  project, and **Allow once** / **Deny** inline on a permission prompt. An
  item whose cause is gone leaves by itself. The orchestrator's open
  questions in its report log are the same items: resolve one in either
  place and it is resolved in both. On the phone the ⚠ sheet groups the
  same way ([#2256]).
- **"Asks you".** An optional switch in the board's ⋯ menu, off by default,
  sends the last message of each agent's turn to a small model on OpenRouter
  to spot a question for you. The agent's card then says «asks you» with its
  role, and the report log gets a line with a jump link. It needs your own
  OpenRouter key, and a monthly cap (USD 1 by default) limits what it
  spends ([#2251]).
- **A task's image album.** A card whose agents made renders or screenshots
  gets an **Images** button with the count and a dot for new ones. The album
  shows every image from the task's conversations and pipeline stages,
  newest first and grouped by stage, and opens each one in the full-screen
  viewer ([#2253]).
- **Ask the orchestrator in parallel.** While the orchestrator is busy with
  a turn, **Ask in parallel** (Ctrl/⌘+Shift+Enter) in its composer sends a
  side question to a copy of it. The copy answers with the orchestrator's
  authority, works live in its own block inside the orchestrator's chat,
  then folds to one line with links to what it touched. It cannot deploy or
  rotate the orchestrator ([#2248]).
- **Anthropic-compatible provider accounts.** Under Claude accounts, **Add
  compatible provider** takes a base URL, a token and model IDs for any
  service that speaks the Anthropic Messages API. Claude Code launches and
  resumes on that account use the provider and its models. The token is
  stored in a file only you can read and never appears in any answer
  ([#2262]).
- **Undo and redo on the board.** On the desktop board, Ctrl+Z / ⌘Z undoes
  your own task moves, text edits and hides, and Ctrl+Shift+Z or Ctrl+Y
  redoes them. Every such edit shows a receipt with Undo. If someone else
  changed the task in the meantime, nothing is undone and the receipt says
  so ([#2234]).
- **Task priority.** A task can be high, normal or low. High tasks sit at
  the top of the Inbox and low ones at the bottom, and the card shows a
  small arrow for high and low. Set it from the card's ⋯ menu, or the task
  sheet on a phone ([#2229]).

### Changed
- **A readable pipeline graph.** A review loop now folds under the stage it
  belongs to, as a strip with the fix stage, its state and the rounds as
  dots, instead of a wire looping around the graph. Every node shows its
  true state, and the attempt caption appears once. The graph on a card is
  one column that never gets wider than the card ([#2277]).
- **Claude stages keep going through a usage limit.** When a Claude
  pipeline stage hits its account's session limit, Delegatus moves the
  conversation to another allowed account of that project and continues it
  there, with the same conversation, worktree and review round. A stage whose
  account you chose yourself stays on it ([#2285]).
- **Merge when the review passes covers more pipelines.** Pipelines whose
  review stage passed are now queued for merge, including older review and
  design-review plans. A final read-only stage that committed its output
  locally no longer blocks the merge ([#2288]).
- **Board layout.** On the desktop board an empty column folds to a narrow
  strip and opens when the mouse rests on it or a card is dragged over it.
  A narrow column widens by itself when the mouse rests in it, or when you
  focus one of its agents from the rail. The orchestrator's report log opens
  beside its chat only where the chat keeps enough width ([#2228], [#2233],
  [#2300]).
- **Messages from agents are labelled.** A message that an agent, an
  orchestrator, a pipeline or Delegatus delivers into a conversation shows
  as an agent card with its sender's role, project and a link to the
  sender, never as your own turn ([#2265]).
- **Models are sized to the task.** Builders and reviewers take a small-change
  tier that runs a lighter model. A docs builder (README, docs, public text)
  starts on Claude Opus, and its fix rounds run a lighter model. An
  orchestrator, architect, reviewer or verifier that an agent launches never
  runs on Sonnet or Haiku; a launch you make yourself keeps the model you
  chose ([#2246]).
- **Agent prompts fit any project.** Every role's standing instructions
  now describe practices and name no language, framework or deploy of their
  own, GitHub issues are used only where GitHub is set up, and each stage
  reports with one shared set of verdicts ([#2301]).
- The orchestrator's wakes wait until it is idle instead of arriving in
  the middle of a turn ([#2293]).
- The README is rewritten in plain language on the same structure ([#2239]).

### Fixed
- **Agents keep their Delegatus tools across a release.** An agent's
  connection to the Delegatus MCP server used to close during a release
  restart and stay closed. It now reconnects to the new release, answers
  with a retryable error during the gap, and follows a self-updated install
  to its new release. If it stays broken, the orchestrator is offered a
  rotation instead of more wakes ([#2267], [#2271]).
- **A failed web restart no longer stops your agents.** If a new release
  and the one before it both fail to start, the web server reports failed
  and the runtime host that runs every agent stays up ([#2289]).
- **Finished agent hosts free their resources again.** A host whose agent
  finished long ago used to stay running because of its old launch record.
  Once its launch has settled and it has been idle past the age threshold,
  it is retired like any other idle host ([#2291]).
- **Accounts.** An account whose Codex usage limit was reset early is
  usable again right away rather than refused until the old reset. A
  conversation stuck in a migration that could never start finishes, and
  sending a message no longer moves an agent off the account it was placed
  on ([#2294], [#2295]).
- **Pipelines.** A stage's worktree uses the pipeline's delivery branch,
  retry keeps commits and uncommitted files, and publication stops with a
  clear next step when the local and remote branches diverge. A stage
  report refused while the store was busy can be sent again. Graph edits
  have a typed MCP schema. Pipeline commits get a fallback author when the
  machine has no git identity. A replaced orchestrator can no longer
  control pipelines, and rotation keeps its standing instructions unless new
  ones are given ([#2273], [#2281], [#2282], [#2283]).
- **Deploys.** A team install's sign-in answer no longer fails the deploy
  health check, and a release loads pipelines recorded with older verdicts
  ([#2263], [#2286]).
- The orchestrator's context meter reads correctly after a message with many
  pasted images, instead of showing about 100 % and urging a rotation
  ([#2297]).
- Agent skills stay available after a pipeline worktree is removed, because
  the CLI links them from the main checkout ([#2241]).

## [1.5.0] — 2026-09-25

### Added
- **A first run starts with the orchestrator.** Until an install has had an
  orchestrator, the Overview opens on one band, "Start with an orchestrator",
  above the columns (above the tabs on the phone). The setup guide is three
  numbered steps that end on a running orchestrator: Engines, Project and
  Orchestrator. Orchestrator names the project and the engine, model and
  account it will run on, each with Change. If something is missing (no
  project, no engine connected, or a signed-out account) it says what, and
  otherwise Create starts the orchestrator in one press. Agents, Phone, Voice
  and Check stay in the same dialog under "Later, any time". The
  orchestrator's draft now reads plainly: one sentence on what it does, an
  example of what to write to it, one "Runs on" row, and its instructions
  folded. A new project opens on its Board ([#2212]).
- **An interface walk.** On a new install, once its orchestrator is live, a
  three-stop walk points at its composer, the board and «Needs you», and ends
  on "Give it the first task". It runs once by itself. Start it again from
  «Interface walk» in the rail menu or the phone's board menu ([#2212]).
- **The orchestrator's report log sits beside its chat.** On the desktop
  board the seat has a Reports column to the right of the chat, which a toggle
  in the seat's head hides. On the phone a button in the seat conversation's
  bar opens it. Each report shows its time, its kind (completed, failed,
  blocked, question, review verdict, status) and its text, with issue and PR
  numbers and board cards as links. New reports arrive live and are marked
  new, and Show older pages back. A per-project **Bridge reports** switch in
  the board's ⋯ menu (and the phone's ⋯ sheet) turns them off. While it is
  off, the orchestrator files nothing and voice relays nothing, and the
  reports already stored are kept ([#2214]).
- **Merge when the review passes.** A per-project setting in the board's ⋯
  menu, off by default. When it is on, Delegatus merges each lane whose
  reviews passed, one at a time per repository. It waits until the head's
  checks have all arrived and finished green, brings a branch that is behind
  up to date, and never resolves a conflict. The lane reads "waiting for
  checks · 12m", "updating from main", "merge stopped" or "merged". A stopped
  merge reaches «Needs you» with its reason, and you can Leave the PR open or
  Try the merge again (`retry-merge` in `pipeline_action`). The orchestrator
  follows the same setting: with it off, it reports "PR ready" and merges only
  when you ask ([#2206], [#2208]).
- **A pipeline can finish its task.** Mark a lane "Finishes the task" from its
  ⋯ menu, the draft editor or `create_pipeline` (`finishesTask`), and the task
  moves to Done once that lane has finished: when it completes, or, with the
  merge setting on and a PR on the lane, once that PR is merged. While another
  pipeline on the task is still open the card says "Done waits for N more
  pipelines", and a task you reopen stays open ([#2208]).
- **Worktrees of merged lanes are removed automatically.** An hourly sweep
  removes a linked worktree once a merged pull request has its branch, and
  the local branch with it. It keeps any checkout that is still in use, has
  uncommitted or unmerged work, or holds ignored files a build cannot
  recreate, and records each reason in `state/worktree-sweep-report.json`.
  Conversations from a removed worktree still group under their repository.
  `DELEGATUS_WORKTREE_SWEEP=0` turns it off, `dry-run` only reports
  ([#2205]).
- **Temp directories stop filling the disk.** Test runs and pipeline stages
  remove the temp directories they make, and an hourly sweep removes
  Delegatus's own stale `llv-*` directories that nothing uses from `/tmp`,
  `/var/tmp` and the state's `scratch` directory, never a pipeline worktree.
  `DELEGATUS_TEMP_SWEEP_MAX_AGE_HOURS` sets the age (default 24, `0` turns it
  off) ([#2197]).
- **A rail of the open agents on the desktop board.** A strip beside the
  columns lists every agent opened in a card, with its role's emblem and
  colour, a short name and a live dot. One click jumps to that agent, × closes
  it, and Alt+J / Alt+K step between them. When space is short it shrinks to a
  count that opens the same list ([#2181]).
- **Activity: your time and your agents' time.** The Activity page (rail
  menu) shows the hours you spent and the time your agents worked, per day and
  per project, over Today, 7 days or 30 days. It records itself as
  transcripts are indexed and pulls other hosts over ssh. Filter the whole
  page to one project from its row or the Project picker. Agent time from a
  host that was not read shows as a lower bound, and your time there as
  Unknown ([#2126], [#2159], [#2164]).
- **The image viewer walks a conversation's pictures.** With a picture open,
  ←/→ or the edge buttons step through every picture in that conversation
  with its position shown (`12 / 26`), and a click on the dimmed area closes
  it ([#2149]).
- **Every new task gets an icon and a colour.** `create_task` takes `color`,
  and the orchestrator picks both by one shared rule. On the phone, task cards
  now lead their title with the task's icon in its colour ([#2155],
  [#2192]).
- **A permission request you can answer.** When Claude asks for a tool in
  your own conversation or an orchestrator's, «Needs you» names the tool, the
  command and the reason, with Allow once and Deny. An unanswered request is
  denied after 10 minutes. Agents answer with `conversation_action`
  `permission` ([#2216]).
- The orchestrator seat on top of the board has a width grip: drag it, use
  ←/→, or double-click for the default. The width is kept per project
  ([#2191]).
- `update_task` edits one line of a task's details (`replaceLine`,
  `removeLine`, `appendLine`), `GET /api/tasks?project=` returns one project's
  tasks, and `pipeline_action` `retry-stage` works with the stage name alone
  ([#2145]).

### Changed
- **After the last review round the builder fixes once more and the lane
  completes.** A lane used to stop and wait for you whenever that fix changed
  code. The findings nobody re-reviewed stay on the lane, which shows "Last
  fix not re-reviewed". "When the rounds are spent" offers *Fix, then
  continue* (the default) or *Fix, then wait for me*. A new `review-loop`
  stage is stored as a reviewer and its fix stage ([#2199], [#2200]).
- **A lane parked on a review says why in one line** and answers in plain
  words: Accept as is (`accept-head`) or Review again, and for a stage that
  stopped before fixing, Accept without review or Review again. Close moved to
  the lane's ⋯ menu ([#2200]).
- **Interface polish.** Agent answers read at a comfortable line length, and
  replies are wider than your own bubble. The Stages sheet draws each stage
  once. A board card's lane actions live in the card's one ⋯ menu, and the
  card drops its status pill because its column already says it. On the
  phone, messages, the composer, Bash cards and the task screen are tidier.
  Presses and folds animate, except under reduced motion ([#2160],
  [#2191]).
- **Board order.** In every column, cards with a working agent come first,
  then the most recently worked, then the rest ([#2156]).
- **Launches check sign-in first.** On a signed-out account the launcher and
  the orchestrator draft say so and offer "Sign in to Claude first", which
  opens the account's Sign in, and they launch nothing ([#2211]).
- **A quiet CLI.** `bunx delegatus-cli` prints its banner and URL first and
  nothing else. Set `DELEGATUS_DEBUG=1` for the startup diagnostics. The
  README opens with a five-step Quick start, and `docker compose` no longer
  needs a `service.env` ([#2178]).
- Role defaults: the prod-auditor runs at high effort, and switching a role
  between Claude and Codex maps it to the GPT-6 models ([#2174]).
- The README leads with what Delegatus is for, and its screenshots render on
  GitHub the way they look in the app ([#2138]).

### Fixed
- **The board scrolls smoothly on large boards.** On a screen at normal
  pixel density, Chrome scrolled the desktop board's page and columns on the
  main thread, so on a board of 173 cards every scroll frame waited for a
  repaint and about half of them (50–57 %) did not move the content. The
  board now scrolls on the compositor: no scroll frame waits for the main
  thread, at most 0.1 % fail to move, and the median delay from wheel to
  paint drops from 18–30 ms to 10–16 ms ([#2219]).
- **Unanswered permission requests no longer wedge a stage.** Claude asks for
  a tool even with permissions bypassed when its safety check flags a command,
  and nothing answered, so the turn waited forever and read as
  "provider_throttled". In a pipeline stage or a delegated agent the request
  is now denied at once with the reason, and the turn goes on. "Throttled" now
  shows only when the provider itself retried ([#2216]).
- **A failed launch stays visible and leaves the task where it was.** The
  task goes back to Inbox, the failed row stays on the card with Open and
  Dismiss, and «Needs you» shows the launch's own error ([#2211]).
- **Newcomer blockers.** Claude sign-in starts for a Claude Code installed
  from npm, a reload shows the current sign-in state, and Create
  orchestrator right after Create project works ([#2186]).
- A fresh install no longer lists another setup's Claude background tasks
  under an "Unresolved project" ([#2180]).
- The desktop «Needs you» counter counts lanes waiting on a decision, as the
  cards and the phone badge already did ([#2133]).
- A card lists a launch as "did not start" only when it really did not start,
  and two or more fold behind one row with Dismiss all ([#2142]).
- After a deploy, a stage the release cut keeps going: a builder's attempt
  stays open, a cut review re-runs on the same head, and a launch caught by
  the handover is relaunched ([#2147]).
- Idle Codex hosts are stopped again after their idle hours ([#2141]).
- The note Delegatus sends to resume an interrupted conversation after a
  restart no longer counts as your input ([#2131]).
- **The Update page's changelog reads as formatted text.** Bold, code and
  links render instead of raw Markdown, PR references open their pull
  requests in a new tab, and each entry shows its lead with the rest behind
  More, never cut inside a span ([#2158]).

### Security
- Dependencies with published advisories were upgraded, and the audit passes
  with an empty allowlist ([#2195]).

## [1.4.0] — 2026-09-24

### Added
- **The phone board is the desktop's kanban.** Inbox, Assigned, Blocked and
  Done are tabs over a pager you swipe between, with the desktop's cards and
  counts. Each tab marks the cards agents are working on and the ones that
  need you, and those are pinned to the top. A long press opens a card's
  sheet: move it to another column, hide it, dismiss what it asks, or open its
  first agent, with Undo. Done opens twenty cards at a time
  ([#2096], [#2083]).
- **The phone Overview is the same kanban across every project.** Like the
  desktop Overview it shows live work only, and its ⚠ badge is the sum of what
  the tabs mark. The ⋯ menu lists the tasks you hid, each with Show
  ([#2107]).
- **A task screen on the phone.** A tap on a task opens it: the title (tap to
  edit), its pipelines with what needs you first, a question or plan waiting
  on you, its links, agents, details and earlier attempts. The status pill
  moves the task between columns, with Undo ([#2100]).
- **A pipeline opens as its stages on the phone.** Passed stages fold into one
  row, the running stage shows its engine, model, role and latest line, and a
  decision is answered inside the stage it stopped on: Skip or Retry the
  stage, or Close the lane or allow One more round when the review budget is
  spent ([#2095]).
- **Conversations open full screen on the phone** from every board, the
  Overview included, and ‹ brings you back to the column and scroll position
  you left ([#2107]).
- **Back on the phone follows the path you took.** Every screen and every
  sheet is one step in the browser history, so the browser's Back, the bar's
  ‹ and the iOS edge swipe each go back exactly one step. A screen comes back
  with its column, scroll position and open sections. Links, notifications
  and search results open over the screen you were on, and each screen has its
  own URL, so a reload lands on it again ([#2109], [#2120]).
- **Task icons.** Every desktop task card draws an icon from
  [lucide](https://lucide.dev) before its title. Pick one by clicking the
  icon, from the card menu's «Icon…» or with `I`; a task without one shows the
  icon its title suggests. `create_task` and `update_task` take `icon`
  ([#2104]).
- **PR and issue chips** on pipelines and task cards: the pull request's number
  and state (open, draft, merged or closed), the issues it closes, and
  "no PR" for a lane whose branch has none yet. One click opens GitHub.
  Attach or detach one by hand from the ⋯ menus, or through
  `pipeline_action` (`attach-link`, `detach-link`) and `update_task`
  (`attachLinks`, `detachLinks`); `get_pipeline` and `get_task` return
  `workLinks` ([#2068]).
- **Every card that needs you says why:** the question's own header, "plan
  approval", "permission prompt", "message not delivered", "needs a decision
  · ‹stage›" or "review budget spent · ‹stage›". One click on ✓ clears the
  card, with Undo, until something new asks. On the phone it is a ✓ on the
  card and Dismiss in its long-press sheet. Agents clear cards with the new
  `dismiss_attention` MCP tool, which only the operator's own session and the
  project's orchestrator seat may call; a worker agent is refused ([#2118]).
- **`request_attention` reaches a phone as a quiet notice** when no desktop is
  open. The screen you are reading does not move; the ⚠ badge gets a dot and
  its sheet lists the request under "From your agents" ([#2118]).
- **A Telegram bot account for agents.** Paste a BotFather token in the
  Telegram panel (on the phone, under Accounts), then switch on, chat by chat,
  where agents may post. Agents list those chats with `telegram_bot_chats`,
  post with `telegram_bot_send`, which reaches allowed chats only, names the
  conversation that sent it and never posts twice for one `clientRequestId`,
  and read what the bot received with `telegram_bot_messages`. A bot sees only
  messages sent after it joined, and in a group it sees all of them only with
  privacy mode off or as an admin. The personal-account connector works as
  before ([#2125]).
- **Images an agent looks at appear in its conversation** as thumbnails that
  open full screen, for Claude, Codex and Copilot, on the phone and the
  desktop, while the turn runs and after it. A picture that is no longer on
  disk says so ([#2079]).
- **Delegatus shows its own memory.** Resources lists the web server, the
  runtime host and their workers apart from the agents, in the footer and the
  panel. The phone gets the resources footer, at the foot of its projects
  sheet ([#2116]).
- **Loading looks like what it loads.** The phone paints its own layout and the
  project's name at once, skeletons take the shape of the board, feed and
  lists they stand in for, and the last board is shown from cache while it
  refreshes (an unchanged one costs an empty `304`). During a deploy the
  header says "reconnecting · showing 13:40", and the red alert waits for a
  minute of failures ([#2076]).
- `/favicon.ico` serves the Delegatus emblem ([#2073]).

### Changed
- **Lighter desktop task cards.** A pipeline on a card is one row with no frame
  of its own: its state and age, the chain of stage pills with the PR chips at
  the end, and the answer in place when the lane waits on you (Skip or Retry
  the stage, Close or One more round). The activity line and the framed
  conversation tiles are gone. The phone draws its pipelines from the same
  block ([#2086]).
- **Waits that ask nothing of you no longer count as "needs you":** a rate
  limit, a stalled turn, a paused lane, and a message still being delivered
  for less than 30 minutes. They keep their words on the card ("stalled ·
  37m") without the badge or the count ([#2118]).
- The feed's jump-to-latest control sits in its own row between the feed and
  the composer, so it never covers a line of text ([#2083]).
- A Deployer whose brief quotes your go and lists the approved steps runs
  those steps without asking again, and an approved in-place rolling restart
  proceeds one replica at a time. Without that approval it still plans,
  validates and stops ([#2090]).
- The orchestrator mandate (v23) and the role prompts were revised for Opus 5.5
  ([#2101]).

### Fixed
- **No more «Untitled task» ghost cards.** Helper and probe conversations no
  longer create tasks, an orchestrator seat's launch gets a named task, a task
  that never got its name shows its conversation's first line, and a card
  counts only conversations that open. A launch that never started
  is listed as «Launch did not start» with Dismiss, and a failed launch shows
  at once as «Launch failed» with its error and a way to Retry.
  `scripts/settle-ghost-tasks.ts` settles the cards left from before, dry run
  first ([#2122]).
- **The board only moves forward.** An answer built from older data than the
  screen already shows is never painted, so counts no longer jump back and a
  closed lane no longer reappears under Needs you ([#2083]).
- A lane cleared on the phone no longer marks its desktop card or counts in
  the header ([#2118]).
- **Messages sent while an account switch waits are kept.** They are delivered
  after the switch, on the new account, in the order they were sent, with
  their text. Before, the switch failed them and emptied their text
  ([#1713]).
- **A completed pipeline's last stage host is stopped** like the others; it
  used to keep running. A host-retirement sweep that retires nothing for a day
  now raises a board signal naming what refused it ([#2114]).
- **Resources are current again.** The collector had failed on every refresh
  since 2026-09-20 and kept serving that day's sessions as if they were
  current. Rows kept from a failed refresh are now marked stale with the time
  they were captured, an empty table after a failed refresh never reads as "no
  agents running", and Copilot sessions are counted ([#2116]).
- **Self-update recovers when the remote moves after the check.** The failed
  step offers Check again, then Update to the newly checked commit with its
  changelog, also after a restart ([#2099]).
- The orchestrator seat wakes for lanes that completed on their own and for
  pull requests opened from a lane's delivery branch ([#2082]).
- An agent-registry write that keeps losing to other writers finishes within
  a bounded number of retries ([#2089]).
- On the phone, a conversation no longer keeps an empty band under its
  composer after a screen slides in ([#2107]).

### Removed
- The systemd install path. Docker is the only way to run Delegatus as a
  service: the legacy tmux supervisor unit
  (`deploy/systemd/agent-log-viewer-legacy-tmux.service`), its installer and
  its session bootstrap script are gone, with the docs that described them.
  `bunx delegatus-cli` and `npm i -g delegatus-cli` are unchanged. When a
  retired unit file is still in `~/.config/systemd/user`, `delegatus` prints
  how to stop and remove it and how to install with Docker, then starts as
  usual ([#2112]).
- The phone's old task editor, and with it the phone's Delete task button and
  its raw assignment list. The task screen replaces it; hide a task from the
  board instead ([#2100]).

## [1.3.0] — 2026-09-23

### Added
- **GitHub Copilot as a third engine.** Start a Copilot agent from the agent
  draft or `spawn_agent`, pick its model and effort, send to it, interrupt it,
  resume it and read its conversation the way you read a Claude or Codex one.
  A message sent during a running Copilot turn interrupts it and starts the
  next turn, and a model or effort change restarts the agent on the same
  session. Each managed Copilot account has a home of its own, signs in with a
  device code from the Accounts panel and shows its monthly allowance in the
  limits footer, and Copilot agents get the Delegatus MCP tools, on Docker
  installs too (#2032, #2039, #2049, #2053). This entry was missing from the 1.3.0 notes and was
  added with 1.4.0.
- An **Update** surface, reached from the rail menu and the phone's board
  menus beside the setup guide. It checks the canonical repository for a newer
  `main`, shows the commits and changelog entries between the running release
  and the new one, and updates the install in one of two ways, decided by the
  server from what the install says about itself. A managed Docker install
  (runtime host with Viewer deployments on) deploys the exact revision the
  check showed through the runtime host's own deployment, and the surface
  follows its phases until web has switched and the runtime host has handed
  itself over. A git checkout started by `agent-log-viewer` builds the new
  revision in a release directory of its own through five live steps (fetch,
  check out, install, build, ready), never where the running processes serve
  from, and then restarts web and the runtime host onto it as two separate
  actions, the second behind an inline confirmation. The launcher performs
  those restarts from PIDs it recorded, and falls back to the release it
  replaced when the new one does not start. Only the operator can update or
  restart: an agent presenting its capability is refused. English and
  Ukrainian (#2007).

### Changed
- The product is Delegatus, published on npm as `delegatus-cli`. Its bins are
  `delegatus` (also `dlg`) and `delegatus-mcp`. `agent-log-viewer` and
  `agent-log-viewer-mcp` keep working and say once that the command was renamed. The repository moved to
  `github.com/Latand/delegatus`; GitHub redirects the old name, so existing
  clones, the self-update check and deploys keep working, and a seat recorded
  under the old repository name still deploys the Viewer.
- Board placements are stored in SQLite (`state.sqlite`, collection `board`),
  one row per project, instead of `board.json`. A pin, a hidden group or a
  view-mode change commits only that project's row in one transaction, so a
  crash can no longer leave the whole board zero-filled or half-written, and one
  project's write never rewrites another's bytes. On first start the existing
  `board.json` is imported and verified by row count and digest, then kept as
  `board.json.imported-<release>`; a directory with a README takes its place
  (#1870).
- A `board.json` that cannot be parsed at all (empty, NUL-filled or truncated)
  is kept as `board.json.unreadable-<time>` and the board starts empty with a
  logged incident, instead of every board request failing.
- Account state is stored in SQLite (`state.sqlite`, collection `accounts`)
  instead of eight JSON files: the Claude and Codex account registries with
  their retirement and removal journals, the account↔project bindings, the
  out-of-pool choice journal, the spawn admission fences, the in-flight Claude
  and Codex login operations, and the account mutation revision. A write
  commits only the rows it changed, in one transaction, so a crash can no
  longer leave a zero-filled or half-written registry. On first start the
  existing files are imported and verified by row count and digest, then kept
  as `<name>.imported-<release>`; a directory with a README takes each of their
  places (#1870).
- Removing an account now commits its registry row, its retirement record and
  its removal journal step in ONE transaction, together with the mutation
  revision that admits them. The revision is the collection's own, so
  `account-mutation-revision.json` is gone and a crash can no longer leave a
  fence that moved without the write it admitted (#1857, #1870).
- Conversation-migration operation journals move into the same database, one
  collection per journal root. The roots stay directories, because the
  per-operation lease that guards them has to be claimable while the database
  is busy (#1870). A release rolled back through the fence gets every journal
  written back as the file it knows, and whatever it journals while it runs is
  folded back into the collection at roll-forward.
- An account store whose file could not be read at the import is recorded as a
  gap rather than imported as empty, and each owner answers as it always did: a
  binding record refuses every read and names the file that was kept, a
  registry reports itself corrupt and refuses mutations, and the out-of-pool
  journal — which nothing consults to decide anything — reports nothing. The
  first successful write clears the gap.
- A state-mutating startup step — the first-boot import of any moved store, its
  rollback mirror, the copy-once move of the legacy state directory — runs only
  in the serving Viewer's release activation, or against a state directory the
  caller named itself. It never runs while Next.js collects page data for a
  build, whatever else is true. A build in a checkout used to resolve whatever
  state directory it found and import it out from under the running Viewer
  (#1905).
- An import record that names no release, in a state directory that has a
  release target, was written by a process that did not own the release, so the
  legacy file still standing beside it is re-imported over those rows rather
  than merged into them (#1905).
- Attention requests, reply suggestions and per-project seat tick settings are
  stored in SQLite (`state.sqlite`, collections `attention`,
  `reply_suggestions` and `seat_tick_settings`) instead of `attention.json`,
  `reply-suggestions.json` and `seat-tick-settings.json`. A write commits only
  the rows it changed, one per request, set, admission receipt or project. The
  attention and suggestion revisions carry on from the numbers the files held,
  so `request_attention` never sees its revision move backwards, and replays
  keyed by `clientRequestId` or by a message key still find their first answer
  after the move. On first start each file is imported and verified by row
  count and digest, then kept as `<name>.imported-<release>`; a directory with
  a README takes its place. A file that cannot be parsed at all is kept as
  `<name>.unreadable-<time>` and that store starts empty with a logged
  incident (#1870).

### Downgrading
- A version older than this one cannot read the SQLite account state and fails
  on the directories left where its files were, naming the path. Upgrade again
  to recover. Replacing a directory with its `<name>.imported-*` copy also
  works, but loses account changes made since the upgrade. Deployed releases
  rolled back through the release fence get every file written back for them
  automatically — the eight account stores and each conversation-migration
  journal alike — and the changes they make are merged at roll-forward.
- A version older than this one cannot read the SQLite board and fails on the
  `board.json` directory, naming the path. Upgrade again to recover. Replacing
  the directory with the `board.json.imported-*` copy also works, but loses
  board changes made since the upgrade. Deployed releases rolled back through
  the release fence get a fresh `board.json` written for them automatically.
- A version older than this one cannot read the SQLite attention requests,
  reply suggestions or seat tick settings, and each finds a directory where its
  file was. Only attention fails at once: its reads error with EISDIR, naming
  the path. The older reply-suggestion and seat tick readers treat any
  unreadable file as empty, so that version shows no drafts and runs every
  project on the default tick (a project whose tick was turned off ticks
  again) until its next write fails on the directory. Upgrade again to recover. Replacing a directory with its
  `<name>.imported-*` copy also works, but loses the changes made since the
  upgrade. Deployed releases rolled back through the release fence get all
  three files written back for them automatically, and the changes they make
  are merged at roll-forward. The runtime host must run this release before
  the Viewer is promoted to it, so that a rollback through the host's
  deployment adapter writes those files back.

## [1.2.2] — 2026-09-19

### Changed
- The task board is stored in SQLite (`state.sqlite`, collection `tasks`)
  instead of `tasks.json`. A write commits only the tasks it changed, in one
  transaction, so a crash can no longer leave a zero-filled or half-written
  board. On first start the existing `tasks.json` is imported and verified by
  row count and digest, then kept as `tasks.json.imported-<release>`; a
  directory with a README takes its place (#1870).
- A `tasks.json` that cannot be parsed at all (empty, NUL-filled or truncated)
  is kept as `tasks.json.unreadable-<time>` and the board starts empty with a
  logged incident, instead of every task request failing.

### Downgrading
- A version older than this one cannot read the SQLite board and fails on the
  `tasks.json` directory, naming the path. Upgrade again to recover. Replacing
  the directory with the `tasks.json.imported-*` copy also works, but loses
  task changes made since the upgrade. Deployed releases rolled back through
  the release fence get a fresh `tasks.json` written for them automatically.

### Fixed
- An orchestrator seat is woken when an agent it spawned outside a pipeline
  finishes, within one check interval, and a child whose transcript cannot be
  read is named with its reason instead of being counted silently (#1881).
- The account removal dialog gives each refusal its own message and says what
  was moved on success (#1857).

### Added
- First-run setup guide: connect engines, choose which engine, model and effort
  each role runs on with cost hints, and a plain refusal when a stage names an
  engine that has no signed-in account. Shipped defaults are unchanged (#1876).
- The orchestrator mandate lists each role's engine, model, effort and access
  from the live role registry (#1880).
- Stage conversation cards lead with the stage and its attempt; the role preset
  is secondary (#1865).

### Upgrade and verification
- Install with `npx agent-log-viewer@1.2.2 --no-open`, or
  `bun install -g agent-log-viewer@1.2.2`.

## [1.2.1] — 2026-09-19

### Fixed
- A project whose folder gains a git origin after first use keeps one identity:
  the orchestrator seat, its tasks and its conversations follow the project from
  its folder key to its repository key, so the seat is woken between stages and
  `request_attention` is accepted. Before this the sidebar showed the project
  twice and the seat was never woken (#1874).
- A pipeline stage stays open while its agent still has a background task
  running, instead of settling as failed and parking the lane (#1441).
- Removing an account succeeds and moves its leftovers into a shared archive;
  conversations stay readable (#1857, first slice).
- Conversations a deploy cuts get one durable continuation (#1835, first slice).
- One layering scale for every overlay: the composer's microphone menu and the
  image preview opened from an expanded conversation are no longer covered
  (#1858).

### Changed
- Account switches are instant and optimistic: the pick shows at once and the
  conversation moves with its next message (#1846).
- The project board header is one 48 px bar that says each fact once, with one
  search and one control style; the close-only Undo/Redo buttons are gone
  (#1801).

### Upgrade and verification
- Install with `npx agent-log-viewer@1.2.1 --no-open`, or
  `bun install -g agent-log-viewer@1.2.1`.

## [1.2.0] — 2026-09-19

### Added
- The kanban board is the desktop board: tasks as status columns, conversations
  inside cards, pipeline summaries with stage graphs and past attempts, in-place
  task editing, colours, group hide with a Hidden tray, account chips and
  pickers on stages, and an Overview across every project (#1695, #1699–#1712,
  #1768, #1820).
- Task cards keep agent context in a collapsed Details field, separate from the
  human description (#1834).
- Pipelines are editable graphs: a started pipeline's stages and edges can be
  edited, stages report completion through one MCP call, fail edges count their
  traversals, and every stage shows who runs it (#1726, #1730, #1743, #1798).
- The Viewer's own state decides pipeline stages; publishing to GitHub is opt-in
  (#1692). `create_pipeline` answers at once while the controller provisions the
  worktree (#1799).
- Seat tick: the Viewer wakes a project's orchestrator seat when work is owed,
  with controls on desktop and phone (#1681, #1749, #1783).
- Model-tier usage limits: tier lines in the accounts dialog and the limits
  footer, and spawns gated by the model they request (#1833, #1842, #1849).
- Native Codex queue, steering and orchestrator Voice (#1636).
- The phone's runtime sheet covers the screen and shows and picks the account
  (#1795).
- Durable, owner-bound review handoffs between agents (#1578).
- MCP: conversation actions reach live hosts, transcript search returns newest
  matches first with stable paging, and pipeline writes answer compactly with
  stage-level reads (#1829, #1828, #1845).

### Changed
- One control hides the project rail, and one puts the footer and the
  orchestrator panel away (#1819, #1802).
- Role prompts name `stage_report` as the completion channel, carry one
  process-cleanup rule, and tell agents when to stop and ask (#1797, #1770,
  #1843).
- A lane just created shows on the board at once, and `request_attention` lands
  on it (#1836).

### Fixed
- Pipelines survive a deploy and a refused spawn: a cut turn resumes, a refused
  spawn retries, a busy refusal never consumes the request id, and a stage whose
  work is done never parks for an unreadable verdict (#1747, #1750, #1766,
  #1756).
- Message delivery: a refused send stays editable, an unconfirmed admission
  reconciles, a queued message stays queued through account contention, and a
  delivered launch prompt never reads as delivering (#1593, #1830, #1716, #1793).
- Memory and speed: one resident worker serves a burst of file polls, finished
  conversations are no longer re-hosted at boot, and opening a conversation does
  less work (#1814, #1812, #1718).
- Seat and rotation: a rotation that cannot seat a readable successor keeps the
  previous seat, and a refused wake can no longer mute a seat (#1757, #1771).
- Accounts: dead pinned receipts stop blocking removal, and manual account
  choice is restored (#1595, #1618).
- Next.js 16.3.3 security patch (#1588).

### Upgrade and verification
- Install with `npx agent-log-viewer@1.2.0 --no-open`, or
  `bun install -g agent-log-viewer@1.2.0`. Node 20.9 or later and Bun 1.4.0 or
  later are required; the launcher runs the server under Bun.

## [1.1.0] — 2026-09-08

### Added
- Mobile navigation, conversation controls, account limits and attention sheets,
  with readable tool runs and recovery actions (#1439).
- Board task layouts, dormant conversation readers and tool chronology (#1564).
- MCP recovery of send/spawn outcomes under the original request key, and
  project/revision-fenced task positioning (#1536, #1545).
- Native Windows process and runtime-host support (#1201), with platform CI.
  See the README for platform limitations.

### Fixed
- Claude authentication recognizes account-scoped macOS Keychain credentials
  when a credentials JSON file is absent. Login completion, discovery and
  admission share credential evidence while preserving account isolation and
  file safety checks (#1550, #1551).
- Startup recovery shares historical snapshots, preserves adopted writers and
  progress, and quiesces before rollback. Serving readiness works through
  trusted gateways (#1553, #1554, #1556, #1567).
- Uncertain delivery keeps its original identity and recovery controls; closing
  a pipeline preserves survivor evidence until process death is established
  (#1539, #1540).
- Feed scroll anchoring survives asynchronous prepends, adjacent reasoning stays
  readable, and phone recovery controls remain reachable (#1532, #1535, #1522).
- Connection-based access checks and authenticated gateway handling protect
  remote access while allowing token-free localhost (#1503, #1549).
- Monitor accounting records owned-child outcomes across wakes (#1544).

### Upgrade and verification
- Install with `npx agent-log-viewer@1.1.0 --no-open`. Node 20.9 or later and
  Bun 1.4.0 or later are required; the launcher runs the server under Bun.
- Package and CLI names, configuration paths and compatibility identifiers stay
  unchanged. This release packages source through `84885e71`; publication does
  not perform a Viewer deployment.
- Release startup verification runs on Linux with private home, state and port.
  Native macOS browser login and a user's real Keychain remain untested by this
  release smoke. Platform CI and synthetic credential tests have narrower scope.

## [1.0.3] — 2026-08-28

- Added the Darwin process-identity implementation used by the Claude login
  fence (#1258). Account-scoped Keychain recognition follows in 1.1.0.
- Included Viewer-owned orchestrator ticks and structured-host retirement
  (#1252, #1237).

## [1.0.2] — 2026-08-25

- The packaged CLI supervises its runtime host, enabling structured operation
  from an npm installation (#1175).
- Structured spawns provision Viewer MCP and receive updated orchestrator
  onboarding (#1173, #1174).

## [1.0.1] — 2026-08-25

- Shipped standalone worker bundles required by npm installations (#1157).
- Included conversation-generation archiving, bounded runtime snapshots and
  per-project orchestrator panel state (#1144, #1147, #1150).

The 1.0.1–1.0.3 entries reconcile existing immutable npm releases and git tags.
They are summaries; the comparison links retain each release's complete history.

## [1.0.0] — 2026-07-31

### Fixed
- A review relay no longer enqueues a continuation into an implementer whose
  account the provider has parked (#611). Publish-readiness treated a
  process-alive, claim-owned structured host as ready to receive a turn without
  asking whether the provider would take one, so findings relayed to a builder
  sitting at a quota-warning prompt went to a host that could not start the
  turn: the item stayed `queued`, the relay stopped, and the lane went on
  looking alive. Recovering it by hand cost a preserve-commit, a fresh pipeline
  and a reviewer re-attach, three times in one evening. Readiness now consults
  the runtime's own account state — the newest limits provenance and the
  durable quota observation the account controller records, never the
  transcript's prose — and a live host whose account is parked is handed back
  held instead of published; it keeps its process and its claim, because the
  park belongs to the account and a replacement host would start parked too.
  The relay withholds the verdict rather than queueing it and re-attempts at
  the provider's own deadline, so nothing is dropped, no timeout is widened, no
  retry budget is spent, and the message keeps the idempotent identity it would
  have been sent under. The wait is visible while it lasts: the round records
  what it waits on and until when, and the board blocks the flow with that
  deadline instead of drawing a lane that is quietly making no progress.
- An agent asking for the operator's attention reaches the desktop that is
  actually open, and the automatic focus lands (#688). Three things had to be
  true for that and none of them were. Presence — who is looking at the viewer —
  lived in one process's memory, written only by the server that receives the
  browser's heartbeat, so every other process on the machine (the MCP server,
  where the agent's tools run) read an empty map and concluded nobody was there;
  it is now mirrored to the shared state dir, which is also what stops
  `operator_snapshot` reporting no active view while the board is open. A raised
  request now names the views that are open at the moment it is raised, rather
  than filling that list in seconds later on some browser's next poll, so the
  answer the agent gets can say who it reached — a phone, a hidden tab and a
  long-silent view are still named by nobody, because none of them will move.
  And the move itself now finds conversations the board draws inside a container
  — a worker that folded into its parent's stack once it went quiet, a reviewer
  round drawn in its flow's deck — instead of reporting a card on the operator's
  screen as gone: the focus index resolves through the same layout the board's
  own links route through, and a conversation the layout left out entirely is
  asked for through the shell before the handoff gives up. A move that happens
  this way is recorded as the automatic follow it is, and leaves the Back
  control that returns the operator to where they were.
- Agent chips on the conversation canvas report the agent's real output, not
  the state of its process (#669). Chip activity now derives from how long ago
  the conversation's transcript last grew, so a lane appending records every
  few seconds reads as working however stale the snapshot's own activity
  verdict has become, and a host that stayed alive with nothing to say gets its
  own state — «alive but silent» after five minutes of transcript silence, a
  steady warning ring and its own tray dot, told apart from both working and
  finished. What the silence means is settled by the transcript's last turn,
  never by its age: a turn still open keeps the chip amber (an in-harness
  subagent owns no process of its own, so its open turn is what carries a
  six-minute tool call through), while a turn that ended cleanly reads as done
  even with the host still attached — so a delivered worker greys out instead
  of sitting amber beside a genuinely wedged one. The chips carry a ticking
  clock, so a state change settles in place: a wedged host leaves the working
  state with no reload and no new scan, and a batch change (several
  conversations killed at once) settles every chip from the one poll that
  carries it.
- The limits widget labels each quota window by the horizon its data actually
  carries (#606). Codex reports every rate-limit window with its own length, and
  a plan without a 5-hour limit sends its weekly window in the `primary` slot;
  ingestion filed windows by slot, so a weekly number was drawn under the "5h"
  label while the weekly window stayed empty and its chart said "no history
  yet". Windows are now routed by their declared length everywhere they enter —
  the app-server snapshot, the transcript fallback and the transcript backfill —
  with the reset horizon as the fallback evidence when a window declares no
  length, and a rounded length (a week reported as 10081 minutes) still reading
  as its horizon. Snapshots cached before the fix are relabelled on read.
  Rate-limit events carrying no windows at all — other limit families — no
  longer stand in for the account's snapshot, and only a snapshot that names
  some window can claim a horizon is unreported, so a windowless read still
  charts the history it has instead of a generic empty state.
- Multi-gigabyte active transcripts no longer starve the Viewer (#287). One
  process-wide scan coordinator now owns every catalog generation: the HTTP
  files cache, the pipeline watchdog, and the account controller join or queue
  behind a single scan instead of multiplying corpus reads, with pinned
  refreshes holding an exclusive lease so their pin overlay never leaks into
  the shared catalog. The remaining open-ended readers honor hard byte
  budgets — authorship proofs resume from persisted checkpoints at 4 MiB per
  path inside a 32 MiB cycle budget, and lineage needle scans cap one
  candidate at 1 MiB inside a 256 KiB generation budget — proven against
  logical 3 GiB transcripts. Transcript-derived metadata now caches by file
  identity alone, so project-state reconciliation recomputes only the
  project/worktree overlay instead of evicting the corpus-wide cache. Runtime
  host responses settle exactly once and every read-only host request carries
  the caller's abort signal, ending the late `socket.end` writes
  (`ERR_STREAM_ALREADY_FINISHED`) after client timeouts.
- Two #507 final-review repairs. (1) An aged-idle passed stage on a
  cursor-bearing active pipeline stays the ONE real stage conversation card. The
  board ran two independent derivations over the same scan — the idle-worker
  auto-collapse (#112) folding quiet pipeline-stage transcripts into the pipeline
  stack, and the #507 F2 rule keeping every current stage's latest transcript
  full-size — and they disagreed, so a passed stage's card could vanish or
  duplicate beside the stack. `pipelineFullPanePaths` now exposes exactly the
  active-pipeline full-pane set, and `ProjectDashboard` protects it from
  collapse, so each stage projects one surface (a five-stage graph reads as five
  real/placeholder cards) with no worker-stack duplicate; older retries and
  completed/closed pipelines still compact. (2) The mobile stage editor is now a
  real modal that owns keyboard focus. Opened above the phone pipeline dock
  sheet, Tab and Shift+Tab stay inside the editor, Escape closes only the editor
  and returns focus to its trigger, and the sheet beneath yields — coordinated
  through a shared modal-layer stack (`useModalLayer`) so only the topmost layer
  traps focus and answers Escape.

### Changed
- Completed the on-canvas pipeline editor visual contract (#507 review). Three
  repairs finish the pivot to composing the whole pipeline on the canvas as real
  cards: (1) desktop stage editing no longer has a nested form/scroller — the
  pipeline group's override panel keeps only pipeline-level controls (draft
  task/spec/repo, lifecycle, retry/skip) and points to the canvas, so every
  per-stage edit (role, model, prompt, order, connections) happens on the real
  conversation/placeholder cards. (2) A completed stage of an active pipeline now
  stays a full conversation card inside the colored group — `compactPipelineArtifactPaths`
  keeps every current stage's latest transcript full-size and folds only
  superseded retries (and completed/closed pipeline history), and an idle
  completed stage whose transcript is no longer surfaced as a live node stands in
  as a full-size completed card that shows the prompt it ran and opens its
  transcript. A five-stage graph now renders as five real/placeholder cards, not
  one live pane beside compact history stubs. (3) The mobile stage editor now
  portals above the phone pipeline dock sheet (z-[80] over the sheet's z-[70]),
  so it is visible and usable at 390px instead of painting under the backdrop.

### Added
- A recurring conversation monitor that surfaces pending, stalled and untracked
  operator requests (#741). It resolves the current orchestrator through the
  durable single-instance record and addresses it by conversation id, so a
  rollover, restart or model swap cannot orphan it the way the hard-coded
  transcript path it replaces did. Resolution includes a read-only host probe,
  because the mechanism it replaces spent over a day nudging a conversation with
  no live host — and because a send into one would resume it. Unproven counts as
  unresolved: a record with no settled path, a probe that errored, and a send
  that had to resume its own audience all fail the run rather than reporting a
  delivery nobody received. Whenever no live orchestrator resolves, the
  condition lands on the board and the run exits non-zero, never a silent
  success. It reads operator-authored messages over a bounded recent window,
  telling them apart from assistant text, tool output and its own nudges (which
  carry a marker precisely so it cannot read its own report back as a request),
  correlates each concrete request against board cards, pipelines, flows, pull
  requests and issues, and classifies it as completed, in flight, stalled, never
  materialized, or awaiting operator confirmation — with correlation scoped to
  the project the request came from, so another board's work cannot suppress it,
  and an issue number named in passing never retires a request nobody did.
  Staleness is judged on genuine stage and round activity rather than a
  container's age. Gaps become board cards through the Viewer API, each stamped
  with the request's fingerprint, so re-running over the same window creates
  nothing further. Cards summarize and never quote the transcript: what leaves
  the monitor is redacted of credentials, email addresses, home directories and
  absolute paths, including the encoded forms. GitHub issues are never created
  from inferred intent — a request for one is surfaced as an unconfirmed
  candidate. Every run appends exactly one audit line, through the viewer's own
  `/api/monitor/runs`, that tells a clean run from a failed or skipped one,
  carrying fingerprints and counts but no transcript text, path or identity; the
  single-flight lock behind `/api/monitor/lock` is an atomic claim, so two
  overlapping runs can never both proceed. Scheduled with
  `bun scripts/conversation-monitor.ts`; design notes in
  `docs/design/conversation-monitor.md`.
- Background music in the Viewer, and one track across the call boundary
  (#732). The Audio settings now carry two independent switches sharing one
  level: music while using the Viewer, and music during a call — the latter the
  renamed old ambient setting, whose Ukrainian label read as an engineering term
  («фоновий шар») rather than as music. With both on, the same track simply
  keeps playing across the call edge in either direction: no teardown, no
  re-init, no position reset, and speech ducking applies for the duration of the
  call as before. With only one on, the edge that silences the music parks it —
  the voice fades out and the position it reached is retained, so the edge that
  brings it back resumes from there instead of replaying the same opening on
  every call — and the parked voice stays alive for its whole fade, so a call
  that ends inside it returns to that very voice instead of stacking a second
  one over the music still sounding. Only a device that wants no music at all
  (the sound master off, both switches off, no asset) tears the track down. The
  music ducks under whoever is talking, read off the transcript the call already
  produces, with the duck owned per mounted composer so a card nobody is
  speaking in cannot let the music back up over the one they are. Every line a
  call inherits is disqualified as speech the moment it goes live, so the line a
  dropped call left mid-sentence — never marked final, and kept on screen on
  purpose — cannot open the next call already ducked. Ambient
  ownership across conversation cards holds through a keyed card switch: React
  destroys the outgoing card's effects before creating the incoming one's, so
  the last lease going away is settled at the end of the tick rather than on the
  instant — a swipe between conversations never restarts, duplicates or drops
  the track.
- On-canvas pipeline stage reordering (#507). A draft's stage cards carry their
  own move-earlier / move-later controls, so the whole conversation graph is
  composed in place on the canvas — no nested form. Each move is offered only
  when it keeps the chain startable (no review-loop ahead of the first run,
  matching the server guard) and rides the shipped optimistic PATCH echo through
  the new `optimisticReorderStage`, which relinks intentional pass/fail edges by
  identity exactly as the server's reorder does. The on-canvas add affordance now
  extends the chain up to the full 8-stage limit (previously capped at 4), and
  the placeholder card body renders the stage prompt as a bounded, clamped
  preview with no nested scrollbar — the full prompt stays editable in the card's
  configuration disclosure.
- Inferred spawn lineage (#341). `POST /api/spawn` no longer requires `src`
  from authenticated agent callers: the durable parent is inferred from the
  caller's own capability-bound conversation, persisted as registry lineage
  (receipt + edge) with a `parentSource` attribution (`explicit` /
  `inferred-caller`), and exposed in the spawn response as `parent`. An
  explicit `src` still wins and is still rejected when it does not resolve to
  the caller; operator-capability callers without `src` proceed as silent
  roots. Lineage stays conversation-id-keyed, so restart, resume, account
  switch, handoff, and the board projection are unchanged.
- Pathless retry for failed task launches (#334). `POST
  /api/tasks/{id}/spawn` accepts `retryOfLaunchId`, relaunching a failed
  assignment from its durable receipt shape (engine, directory, model,
  effort, pinned account) with a server-minted fresh attempt id — the
  terminal receipt is never replayed and the failed audit assignment is
  preserved. The task card's failed assignment chip and the mobile task
  sheet gain a compact retry-launch control that needs no transcript path.
- Reviewer isolation and bounded, tracked agent nesting (#393). Reviewer and
  verifier sessions keep full filesystem, shell, GitHub, and browser access but
  have zero child-spawn capability: every launch they originate — direct
  `/api/spawn`, pipeline creation, or any future MCP surface routed through the
  registry — is terminally rejected before a child transcript or process
  exists, with a durable typed rejection receipt (`reviewer_origin_spawn` /
  `nesting_depth_exceeded`) and actionable guidance. Every delegated launch
  durably records its role and delegation depth (plus parent, membership,
  account, and engine) before execution, and a new operator-only
  `maxAgentNestingDepth` setting (`GET`/`PATCH /api/spawn/policy`,
  conservative default 2) bounds delegation chains. Resume, restart adoption,
  account switch, and stage retries conserve the recorded identity; reviewer
  resume profiles always deny native multi-agent tools.
- Demo motion pipeline (`bun run demo:motion`, stage B of the demo media
  effort): storyboard-as-data recordings of the four key flows rendered as
  loopable GIFs plus a stitched `docs/media/demo.mp4`, reusing the stage A
  fixture, browser image, and pixel gates. The README now leads with the hero
  GIF and a feature tour; regeneration commands live in
  `docs/media/README.md`.

### Fixed
- Stale structured launches now converge while the server runs (#334): a
  bounded, idempotent reaper-cycle pass turns dead-evidence pending launches
  (no live admission owner, host entry, or runtime session past the timeout)
  into the durable retry-safe `failed` state — recovering instead when strong
  delivery evidence exists — so permanent placeholder spinners and blocked
  composers no longer wait for a replay request or a restart.
- `viewer.snapshot` resolves `spawn:<launchId>` visible paths (#342): a
  materialized launch returns its real conversation (annotated with
  `resolvedFrom`), an unresolved one returns a typed `spawn-stub` with the
  durable launch state in the additive `stubs` array, and `omittedCount`
  covers only genuine budget truncation instead of silently dropping spawn
  placeholders.
- Terminal spawn placeholders retire from the board projection after 24 hours
  (#342): a pure read-model bound (no registry writes, no deletions, restart-
  invariant) that converges the accumulated placeholder baseline while
  receipts, conversations, lineage, transcripts, tasks, and active pane-less
  agents stay intact; recent terminal launches keep their prominent card and
  launch-history tiers.

### Changed
- Current product prose, static page metadata, and the CLI startup banner use
  the `Agent Log Viewer` display name. Compatibility identifiers stay stable:
  the `agent-log-viewer` package and CLI, `LLV_*` variables, `llv_auth`, browser
  storage keys, supported legacy config/cache paths, and the existing repository URL.

## [0.11.2] — 2026-07-08

### Added
- Task curator API: `/api/tasks/curator` surfaces recent real user inputs with
  transcript context and accepts short curated proposals that become board
  tasks with source fingerprints. `GET` scopes to every project or one via
  `?project=`, and returns a `projects` discovery list — so an automation can
  poke the viewer from anywhere and capture all boards or a single one.
- Resource cleanup now has a guarded "kill all agents" control for a deliberate
  clean slate across tracked agent panes.

### Changed
- Automatic task inbox capture required an explicit opt-in.

### Fixed
- Finished Codex worktree sessions under `~/.codex/worktrees/<id>/<repo>` keep
  grouping under the parent repo after the ephemeral checkout disappears.
- Workflow setup no longer reports a just-launched command as "interrupted": a
  short settle window anchored on the launch artifact absorbs the spawn/exit
  race between the pid becoming visible and the exit-code trailer landing.

## [0.11.1] — 2026-07-08

### Added
- Composer send now has a compact context menu with a quick "Yes, continue"
  action, mirroring the microphone backend menu pattern.

### Fixed
- Orphaned workflow records no longer keep missing repositories visible in the
  project rail. A workflow is listed only when its workspace still exists or a
  linked transcript is present in the current scan.

## [0.10.0] — 2026-07-08

### Added
- Docker runtime: a `Dockerfile` and `docker-compose.yml` build `.next` inside
  the image from a clean environment and run the viewer with host parity — host
  network and PID namespace, the host home tree and tmux socket, and
  `nsenter` shims that exec the exact host `claude`/`codex`/`bun`/`uv`/`tmux`.
  Prod runs as the `viewer` service on `127.0.0.1:8898` with
  `restart: unless-stopped`; a `test` profile brings up a second instance on
  another port. Reproducibility, not isolation — see `docs/docker.md`.
- Idle conversation roots now appear in the quiet history list even when they
  head an active group, marked to set them apart from fully-quiet roots.

### Changed
- The prod deployment moved from the `agent-log-viewer.service` systemd user
  unit to Docker Compose; the systemd unit is disabled. `scripts/rebuild.sh`
  now rebuilds and redeploys the container (still verifying the served CSS the
  HTML references returns 200).
- Removed Codex companion-job support. The viewer no longer scans, links, or
  renders `~/.claude/plugins/data/codex-openai-codex/state` jobs — the
  `codex-jobs` root and its parentage linking are gone. Codex spawning was
  never routed through the companion plugin (it uses tmux directly), so
  spawn behavior is unchanged.

### Fixed
- Spawning an agent survives a deleted tmux server cwd: the pane receives an
  explicit `cd` into the target directory before the boot command, so a stale
  server working directory no longer aborts the launch.
- An archived project revives when an agent inside it is running again: an
  idle-but-running conversation un-hides its project instead of staying hidden.

## [0.9.3] — 2026-07-07

### Changed
- Task cards hand off instead of firing. Dropping a task's arrow onto a live
  agent (or clicking a routed target) now seeds that pane's composer with the
  task text and never auto-sends; a removable link records where it was routed,
  and a "detach" action unlinks an assignment. Quiet projects render on the
  canvas with a scheme/list view toggle. Message-feed images referenced by a
  local path embed inline instead of showing as bare links.
- Resumed sessions are matched to their running process. Transcript→pid
  attribution now recognizes `--resume <id>` and `codex resume <id>`, so a
  resumed pane is correctly identified in the viewer.

### Fixed
- Handoff assignments persist. The task store validator accepts the `handoff`
  state, so a task routed to a pane is no longer dropped on the next load.

### Security
- The local image proxy (`/api/image`) is hardened: it rejects cross-origin and
  DNS-rebind requests (same Host/Origin gate as the mutating routes), resolves
  symlinks and re-checks home containment before reading, and no longer serves
  SVG inline (which could run same-origin script).

## [0.9.1] — 2026-07-06

### Changed
- The codebase is English by default: hardcoded Ukrainian strings (API error
  responses, display labels, transcribe messages) and internal `kind`/`project`
  values are now English. The Ukrainian UI locale (`src/lib/i18n/uk.ts`) and the
  CLI's Ukrainian messages are unchanged, so a uk locale still gets a Ukrainian
  UI; only the default and the non-localized internals moved to English.

## [0.9.0] — 2026-07-06

### Fixed
- CLI no longer kills its own healthy server on startup. The readiness probe
  reused the 200 ms poll interval as its per-request socket timeout, but the
  probe hits `/api/files`, which scans every log under `~/.claude` and
  `~/.codex`; past a few hundred conversations that scan takes 250–600 ms, so
  every probe aborted early and the launcher declared a timeout after 15 s. The
  probe now has its own 5 s socket timeout.
- No more "nothing found" flash while the conversation list loads. The sidebar,
  switchboard and mobile focus view showed their empty state on first paint,
  before the first `/api/files` response arrived; they now show a loading
  spinner until the first fetch settles.

## [0.8.0] — 2026-07-06

### Added
- Mobile shell: trimmed pane chips, composer tools folded behind one toggle,
  attention badge in the header.
- Feed copy affordances: inline monospace chips copy themselves on click;
  code blocks and command outputs get a hover copy button, with a clipboard
  fallback for plain-http LAN origins.

### Changed
- Dictation starts faster: mic acquisition overlaps a prewarmed live token.

## [0.7.0] — 2026-07-06

The board fast path — the release that makes the scheme keep up with a dozen
live agents at once.

### Added
- Server-push log tailing: `GET /api/logs/stream` (SSE over `fs.watch` with a
  safety re-stat and heartbeat); the client falls back to batched polling
  automatically when the stream drops.
- Batched channels: one `POST /api/logs` per tick for every visible pane's
  forward read (byte-budgeted), one `POST /api/tmux/targets` for all pane
  target lookups.
- `ETag`/`If-None-Match` on `/api/files` — unchanged payloads come back as a
  bodyless 304.

### Changed
- Incremental feed parsing: each pane parses only appended transcript lines;
  cross-line effects land copy-on-write, so unchanged messages keep identity
  and skip markdown re-render entirely (measured 225× less parse work per
  tick on a 10 MB transcript).
- Panes sleep when they cannot be seen: off-viewport (IntersectionObserver)
  and behind the far-zoom identity labels. Activity dots, questions and
  notifications keep riding the files poll.
- Scanner discovery and link glob scans became cooperative: async walks with
  bounded concurrency and event-loop yields, so `/api/files` no longer stalls
  log responses behind it.
- One shared 128 KB tail read+parse per growing transcript per scan instead
  of 4–6; `/proc` and tmux pane-map memos now outlive the 10 s poll.
- Pane header reworked into two rows: identity + actions on top, metadata
  chips below; cleanup list names sessions by argv session uuid.

## [0.6.0] — 2026-07-06

### Added
- Reasoning level and codex fast/standard toggle on every new-agent surface.
- System resources panel: RAM/swap rail block with per-agent-session memory
  (over tmux pane trees) and a stale-session cleanup panel.
- Microphone engine menu (right-click): pick the transcription backend; a
  visible "starting" state while the recording pipeline connects.
- Chime when a new subagent or agent link appears.

## [0.5.0] — 2026-07-05

### Changed
- Viewer state moved out of `~/.claude` into `~/.config/agent-log-viewer`
  (atomic, retryable migration of the legacy directory).
- npm releases are published from CI on tag push via trusted publishing.

## [0.4.0] — 2026-07-05

### Added
- Agent workflows: multi-step templates (stage → fixer → PR body) with a
  state machine, provisioning, draft cards and a docked strip.
- Task handoff arrow: hand a board task to an agent by pulling an arrow.

### Fixed
- Anchored feed scroll across layout reshuffles.

## [0.3.0] — 2026-07-05

### Added
- Lasso multi-select with ephemeral bulk-action sessions on the scheme board.
- Board tasks: sticky cards over the panes with delivery to agents, mobile
  task sheet with STT/images, minimap task dots.
- Attention queue («needs me») with rail counts.
- Expand any conversation pane to the full window and collapse back.

## [0.2.0] — 2026-07-05

### Added
- i18n (English + Ukrainian) across the UI and CLI.
- Mobile mode: focused conversation, full-screen map, project drawer.
- Live dictation UI and TUI menu cards; the scanner parses waiting TUI menus
  and answers them by key.
- Archived projects.

### Changed
- Scheme-canvas jank cut with many agents: memoized feed, rAF camera,
  smaller panes.

## [0.1.1] — 2026-07-05

### Added
- In-app QR onboarding for phone access; hardened Tailscale flow.
- Unified config dirs; short-lived transcription tokens.

## [0.1.0] — 2026-07-04

Initial public release, packaged as `agent-log-viewer` with a `bunx` CLI.

- Local web UI that tails Codex / Claude Code transcripts into a live
  chat-style feed with a session parentage tree.
- Project scheme canvas: conversations as cards on a pannable, zoomable
  world with parent→child arrows, minimap, review-loop cycles.
- tmux composer: message, interrupt or kill any tracked agent; spawn new
  agents; codex spawn lineage survives process exit.
- Implement→review flows with fresh headless reviewer rounds.
- Remote access over Tailscale behind a token gate.

[Unreleased]: https://github.com/Latand/delegatus/compare/v2.10.0...HEAD
[2.10.0]: https://github.com/Latand/delegatus/compare/v2.9.0...v2.10.0
[2.9.0]: https://github.com/Latand/delegatus/compare/v2.8.0...v2.9.0
[2.8.0]: https://github.com/Latand/delegatus/compare/1c1344776a599789fd90eb925adad361eafec4da...1f1cdc9733962c70fe2fbb4ee1dc111221e01728
[2.7.0]: https://github.com/Latand/delegatus/compare/0e536253bb6cc31580432503eca482e0f82c6ec7...1c1344776a599789fd90eb925adad361eafec4da
[2.6.0]: https://github.com/Latand/delegatus/compare/d77a75c2a94267f88d3438472559cf495e8ebd72...0e536253bb6cc31580432503eca482e0f82c6ec7
[2.5.0]: https://github.com/Latand/delegatus/compare/9ca90b0e18a402d35cee267ae61e3b00b4b71fab...d77a75c2a94267f88d3438472559cf495e8ebd72
[2.4.0]: https://github.com/Latand/delegatus/compare/49a4246d2d591c06796880bac4f8bec65453bac0...9ca90b0e18a402d35cee267ae61e3b00b4b71fab
[2.3.0]: https://github.com/Latand/delegatus/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/Latand/delegatus/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/Latand/delegatus/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/Latand/delegatus/compare/v1.16.0...v2.0.0
[1.16.0]: https://github.com/Latand/delegatus/compare/v1.15.0...v1.16.0
[1.15.0]: https://github.com/Latand/delegatus/compare/v1.14.0...v1.15.0
[1.14.0]: https://github.com/Latand/delegatus/compare/v1.13.0...v1.14.0
[1.13.0]: https://github.com/Latand/delegatus/compare/v1.12.0...v1.13.0
[1.12.0]: https://github.com/Latand/delegatus/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/Latand/delegatus/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/Latand/delegatus/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/Latand/delegatus/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/Latand/delegatus/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/Latand/delegatus/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/Latand/delegatus/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/Latand/delegatus/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/Latand/delegatus/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/Latand/delegatus/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/Latand/delegatus/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/Latand/live-log-viewer-next/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/Latand/live-log-viewer-next/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/Latand/live-log-viewer-next/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/Latand/live-log-viewer-next/compare/v1.0.3...v1.1.0
[1.0.3]: https://github.com/Latand/live-log-viewer-next/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/Latand/live-log-viewer-next/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Latand/live-log-viewer-next/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Latand/live-log-viewer-next/compare/v0.11.7...v1.0.0
[0.11.2]: https://github.com/Latand/live-log-viewer-next/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/Latand/live-log-viewer-next/compare/v0.10.0...v0.11.1
[0.10.0]: https://github.com/Latand/live-log-viewer-next/compare/v0.9.3...v0.10.0
[0.9.3]: https://github.com/Latand/live-log-viewer-next/compare/v0.9.1...v0.9.3
[0.9.1]: https://github.com/Latand/live-log-viewer-next/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/Latand/live-log-viewer-next/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Latand/live-log-viewer-next/compare/714badd...v0.8.0
[0.7.0]: https://github.com/Latand/live-log-viewer-next/compare/v0.6.0...714badd
[0.6.0]: https://github.com/Latand/live-log-viewer-next/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Latand/live-log-viewer-next/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Latand/live-log-viewer-next/compare/9608413...v0.4.0
[0.3.0]: https://github.com/Latand/live-log-viewer-next/compare/3e974b0...9608413
[0.2.0]: https://github.com/Latand/live-log-viewer-next/compare/fc7eccc...3e974b0
[0.1.1]: https://github.com/Latand/live-log-viewer-next/compare/1b5dd63...fc7eccc
[0.1.0]: https://github.com/Latand/live-log-viewer-next/commit/1b5dd63

[#1713]: https://github.com/Latand/delegatus/pull/1713
[#2068]: https://github.com/Latand/delegatus/pull/2068
[#2073]: https://github.com/Latand/delegatus/pull/2073
[#2076]: https://github.com/Latand/delegatus/pull/2076
[#2079]: https://github.com/Latand/delegatus/pull/2079
[#2082]: https://github.com/Latand/delegatus/pull/2082
[#2083]: https://github.com/Latand/delegatus/pull/2083
[#2086]: https://github.com/Latand/delegatus/pull/2086
[#2089]: https://github.com/Latand/delegatus/pull/2089
[#2090]: https://github.com/Latand/delegatus/pull/2090
[#2095]: https://github.com/Latand/delegatus/pull/2095
[#2096]: https://github.com/Latand/delegatus/pull/2096
[#2099]: https://github.com/Latand/delegatus/pull/2099
[#2100]: https://github.com/Latand/delegatus/pull/2100
[#2101]: https://github.com/Latand/delegatus/pull/2101
[#2104]: https://github.com/Latand/delegatus/pull/2104
[#2107]: https://github.com/Latand/delegatus/pull/2107
[#2109]: https://github.com/Latand/delegatus/pull/2109
[#2112]: https://github.com/Latand/delegatus/pull/2112
[#2114]: https://github.com/Latand/delegatus/pull/2114
[#2116]: https://github.com/Latand/delegatus/pull/2116
[#2118]: https://github.com/Latand/delegatus/pull/2118
[#2120]: https://github.com/Latand/delegatus/pull/2120
[#2122]: https://github.com/Latand/delegatus/pull/2122
[#2125]: https://github.com/Latand/delegatus/pull/2125
[#2158]: https://github.com/Latand/delegatus/pull/2158
[#2126]: https://github.com/Latand/delegatus/pull/2126
[#2131]: https://github.com/Latand/delegatus/pull/2131
[#2133]: https://github.com/Latand/delegatus/pull/2133
[#2138]: https://github.com/Latand/delegatus/pull/2138
[#2141]: https://github.com/Latand/delegatus/pull/2141
[#2142]: https://github.com/Latand/delegatus/pull/2142
[#2145]: https://github.com/Latand/delegatus/pull/2145
[#2147]: https://github.com/Latand/delegatus/pull/2147
[#2149]: https://github.com/Latand/delegatus/pull/2149
[#2155]: https://github.com/Latand/delegatus/pull/2155
[#2156]: https://github.com/Latand/delegatus/pull/2156
[#2159]: https://github.com/Latand/delegatus/pull/2159
[#2160]: https://github.com/Latand/delegatus/pull/2160
[#2164]: https://github.com/Latand/delegatus/pull/2164
[#2174]: https://github.com/Latand/delegatus/pull/2174
[#2178]: https://github.com/Latand/delegatus/pull/2178
[#2180]: https://github.com/Latand/delegatus/pull/2180
[#2181]: https://github.com/Latand/delegatus/pull/2181
[#2186]: https://github.com/Latand/delegatus/pull/2186
[#2191]: https://github.com/Latand/delegatus/pull/2191
[#2192]: https://github.com/Latand/delegatus/pull/2192
[#2195]: https://github.com/Latand/delegatus/pull/2195
[#2197]: https://github.com/Latand/delegatus/pull/2197
[#2199]: https://github.com/Latand/delegatus/pull/2199
[#2200]: https://github.com/Latand/delegatus/pull/2200
[#2205]: https://github.com/Latand/delegatus/pull/2205
[#2206]: https://github.com/Latand/delegatus/pull/2206
[#2208]: https://github.com/Latand/delegatus/pull/2208
[#2211]: https://github.com/Latand/delegatus/pull/2211
[#2212]: https://github.com/Latand/delegatus/pull/2212
[#2214]: https://github.com/Latand/delegatus/pull/2214
[#2216]: https://github.com/Latand/delegatus/pull/2216
[#2219]: https://github.com/Latand/delegatus/pull/2219
[#2224]: https://github.com/Latand/delegatus/pull/2224
[#2228]: https://github.com/Latand/delegatus/pull/2228
[#2229]: https://github.com/Latand/delegatus/pull/2229
[#2233]: https://github.com/Latand/delegatus/pull/2233
[#2234]: https://github.com/Latand/delegatus/pull/2234
[#2236]: https://github.com/Latand/delegatus/pull/2236
[#2237]: https://github.com/Latand/delegatus/pull/2237
[#2238]: https://github.com/Latand/delegatus/pull/2238
[#2239]: https://github.com/Latand/delegatus/pull/2239
[#2241]: https://github.com/Latand/delegatus/pull/2241
[#2242]: https://github.com/Latand/delegatus/pull/2242
[#2243]: https://github.com/Latand/delegatus/pull/2243
[#2246]: https://github.com/Latand/delegatus/pull/2246
[#2248]: https://github.com/Latand/delegatus/pull/2248
[#2249]: https://github.com/Latand/delegatus/pull/2249
[#2251]: https://github.com/Latand/delegatus/pull/2251
[#2253]: https://github.com/Latand/delegatus/pull/2253
[#2256]: https://github.com/Latand/delegatus/pull/2256
[#2260]: https://github.com/Latand/delegatus/pull/2260
[#2262]: https://github.com/Latand/delegatus/pull/2262
[#2263]: https://github.com/Latand/delegatus/pull/2263
[#2264]: https://github.com/Latand/delegatus/pull/2264
[#2265]: https://github.com/Latand/delegatus/pull/2265
[#2267]: https://github.com/Latand/delegatus/pull/2267
[#2270]: https://github.com/Latand/delegatus/pull/2270
[#2271]: https://github.com/Latand/delegatus/pull/2271
[#2273]: https://github.com/Latand/delegatus/pull/2273
[#2277]: https://github.com/Latand/delegatus/pull/2277
[#2280]: https://github.com/Latand/delegatus/pull/2280
[#2281]: https://github.com/Latand/delegatus/pull/2281
[#2282]: https://github.com/Latand/delegatus/pull/2282
[#2283]: https://github.com/Latand/delegatus/pull/2283
[#2285]: https://github.com/Latand/delegatus/pull/2285
[#2286]: https://github.com/Latand/delegatus/pull/2286
[#2287]: https://github.com/Latand/delegatus/pull/2287
[#2288]: https://github.com/Latand/delegatus/pull/2288
[#2289]: https://github.com/Latand/delegatus/pull/2289
[#2291]: https://github.com/Latand/delegatus/pull/2291
[#2293]: https://github.com/Latand/delegatus/pull/2293
[#2294]: https://github.com/Latand/delegatus/pull/2294
[#2295]: https://github.com/Latand/delegatus/pull/2295
[#2297]: https://github.com/Latand/delegatus/pull/2297
[#2298]: https://github.com/Latand/delegatus/pull/2298
[#2300]: https://github.com/Latand/delegatus/pull/2300
[#2301]: https://github.com/Latand/delegatus/pull/2301
[#2303]: https://github.com/Latand/delegatus/pull/2303
[#2302]: https://github.com/Latand/delegatus/pull/2302
[#2305]: https://github.com/Latand/delegatus/pull/2305
[#2308]: https://github.com/Latand/delegatus/pull/2308
[#2309]: https://github.com/Latand/delegatus/pull/2309
[#2311]: https://github.com/Latand/delegatus/pull/2311
[#2312]: https://github.com/Latand/delegatus/pull/2312
[#2313]: https://github.com/Latand/delegatus/pull/2313
[#2315]: https://github.com/Latand/delegatus/pull/2315
[#2316]: https://github.com/Latand/delegatus/pull/2316
[#2317]: https://github.com/Latand/delegatus/pull/2317
[#2318]: https://github.com/Latand/delegatus/pull/2318
[#2320]: https://github.com/Latand/delegatus/pull/2320
[#2325]: https://github.com/Latand/delegatus/pull/2325
[#2326]: https://github.com/Latand/delegatus/pull/2326
[#2327]: https://github.com/Latand/delegatus/pull/2327
[#2331]: https://github.com/Latand/delegatus/pull/2331
[#2333]: https://github.com/Latand/delegatus/pull/2333
[#2334]: https://github.com/Latand/delegatus/pull/2334
[#2335]: https://github.com/Latand/delegatus/pull/2335
[#2336]: https://github.com/Latand/delegatus/pull/2336
[#2337]: https://github.com/Latand/delegatus/pull/2337
[#2338]: https://github.com/Latand/delegatus/pull/2338
[#2339]: https://github.com/Latand/delegatus/pull/2339
[#2340]: https://github.com/Latand/delegatus/pull/2340
[#2342]: https://github.com/Latand/delegatus/pull/2342
[#2343]: https://github.com/Latand/delegatus/pull/2343
[#2347]: https://github.com/Latand/delegatus/pull/2347
[#2348]: https://github.com/Latand/delegatus/pull/2348
[#2349]: https://github.com/Latand/delegatus/pull/2349
[#2350]: https://github.com/Latand/delegatus/pull/2350
[#2355]: https://github.com/Latand/delegatus/pull/2355
[#2358]: https://github.com/Latand/delegatus/pull/2358
[#2359]: https://github.com/Latand/delegatus/pull/2359
[#2360]: https://github.com/Latand/delegatus/pull/2360
[#2363]: https://github.com/Latand/delegatus/pull/2363
[#2365]: https://github.com/Latand/delegatus/pull/2365
[#2366]: https://github.com/Latand/delegatus/pull/2366
[#2368]: https://github.com/Latand/delegatus/pull/2368
[#2370]: https://github.com/Latand/delegatus/pull/2370
[#2376]: https://github.com/Latand/delegatus/pull/2376
[#2377]: https://github.com/Latand/delegatus/pull/2377
[#2380]: https://github.com/Latand/delegatus/pull/2380
[#2382]: https://github.com/Latand/delegatus/pull/2382
[#2383]: https://github.com/Latand/delegatus/pull/2383
[#2384]: https://github.com/Latand/delegatus/pull/2384
[#2385]: https://github.com/Latand/delegatus/pull/2385
[#2387]: https://github.com/Latand/delegatus/pull/2387
[#2388]: https://github.com/Latand/delegatus/pull/2388
[#2372]: https://github.com/Latand/delegatus/pull/2372
[#2373]: https://github.com/Latand/delegatus/pull/2373
[#2389]: https://github.com/Latand/delegatus/pull/2389
[#2396]: https://github.com/Latand/delegatus/pull/2396
[#2397]: https://github.com/Latand/delegatus/pull/2397
[#2398]: https://github.com/Latand/delegatus/pull/2398
[#2399]: https://github.com/Latand/delegatus/pull/2399
[#2400]: https://github.com/Latand/delegatus/pull/2400
[#2402]: https://github.com/Latand/delegatus/pull/2402
[#2405]: https://github.com/Latand/delegatus/pull/2405
[#2406]: https://github.com/Latand/delegatus/pull/2406
[#2407]: https://github.com/Latand/delegatus/pull/2407
[#2408]: https://github.com/Latand/delegatus/pull/2408
[#2409]: https://github.com/Latand/delegatus/pull/2409
[#2410]: https://github.com/Latand/delegatus/pull/2410
[#2411]: https://github.com/Latand/delegatus/pull/2411
[#2412]: https://github.com/Latand/delegatus/pull/2412
[#2413]: https://github.com/Latand/delegatus/pull/2413
[#2414]: https://github.com/Latand/delegatus/pull/2414
[#2415]: https://github.com/Latand/delegatus/pull/2415
[#2416]: https://github.com/Latand/delegatus/pull/2416
[#2417]: https://github.com/Latand/delegatus/pull/2417
[#2418]: https://github.com/Latand/delegatus/pull/2418
[#2419]: https://github.com/Latand/delegatus/pull/2419
[#2420]: https://github.com/Latand/delegatus/pull/2420
[#2421]: https://github.com/Latand/delegatus/pull/2421
[#2422]: https://github.com/Latand/delegatus/pull/2422
[#2423]: https://github.com/Latand/delegatus/pull/2423
[#2425]: https://github.com/Latand/delegatus/pull/2425
[#2426]: https://github.com/Latand/delegatus/pull/2426
[#2427]: https://github.com/Latand/delegatus/pull/2427
[#2428]: https://github.com/Latand/delegatus/pull/2428
[#2429]: https://github.com/Latand/delegatus/pull/2429
[#2430]: https://github.com/Latand/delegatus/pull/2430
[#2431]: https://github.com/Latand/delegatus/pull/2431
[#2432]: https://github.com/Latand/delegatus/pull/2432
[#2433]: https://github.com/Latand/delegatus/pull/2433
[#2434]: https://github.com/Latand/delegatus/pull/2434
[#2435]: https://github.com/Latand/delegatus/pull/2435
[#2436]: https://github.com/Latand/delegatus/pull/2436
[#2437]: https://github.com/Latand/delegatus/pull/2437
[#2438]: https://github.com/Latand/delegatus/pull/2438
[#2439]: https://github.com/Latand/delegatus/pull/2439
[#2440]: https://github.com/Latand/delegatus/pull/2440
[#2441]: https://github.com/Latand/delegatus/pull/2441
[#2442]: https://github.com/Latand/delegatus/pull/2442
[#2443]: https://github.com/Latand/delegatus/pull/2443
[#2444]: https://github.com/Latand/delegatus/pull/2444
[#2445]: https://github.com/Latand/delegatus/pull/2445
[#2446]: https://github.com/Latand/delegatus/pull/2446
[#2447]: https://github.com/Latand/delegatus/pull/2447
[#2448]: https://github.com/Latand/delegatus/pull/2448
[#2449]: https://github.com/Latand/delegatus/pull/2449
[#2450]: https://github.com/Latand/delegatus/pull/2450
[#2451]: https://github.com/Latand/delegatus/pull/2451
[#2452]: https://github.com/Latand/delegatus/pull/2452
[#2453]: https://github.com/Latand/delegatus/pull/2453
[#2454]: https://github.com/Latand/delegatus/pull/2454
[#2455]: https://github.com/Latand/delegatus/pull/2455
[#2456]: https://github.com/Latand/delegatus/pull/2456
[#2457]: https://github.com/Latand/delegatus/pull/2457
[#2458]: https://github.com/Latand/delegatus/pull/2458
[#2463]: https://github.com/Latand/delegatus/pull/2463
[#2464]: https://github.com/Latand/delegatus/pull/2464
[#2465]: https://github.com/Latand/delegatus/pull/2465
[#2466]: https://github.com/Latand/delegatus/pull/2466
[#2468]: https://github.com/Latand/delegatus/pull/2468
[#2469]: https://github.com/Latand/delegatus/pull/2469
[#2470]: https://github.com/Latand/delegatus/pull/2470
[#2471]: https://github.com/Latand/delegatus/pull/2471
[#2472]: https://github.com/Latand/delegatus/pull/2472
[#2473]: https://github.com/Latand/delegatus/pull/2473
[#2474]: https://github.com/Latand/delegatus/pull/2474
[#2475]: https://github.com/Latand/delegatus/pull/2475
[#2476]: https://github.com/Latand/delegatus/pull/2476
[#2477]: https://github.com/Latand/delegatus/pull/2477
[#2478]: https://github.com/Latand/delegatus/pull/2478
[#2479]: https://github.com/Latand/delegatus/pull/2479
[#2480]: https://github.com/Latand/delegatus/pull/2480
[#2481]: https://github.com/Latand/delegatus/pull/2481
[#2482]: https://github.com/Latand/delegatus/pull/2482
[#2483]: https://github.com/Latand/delegatus/pull/2483
[#2484]: https://github.com/Latand/delegatus/pull/2484
[#2485]: https://github.com/Latand/delegatus/pull/2485
[#2486]: https://github.com/Latand/delegatus/pull/2486
[#2487]: https://github.com/Latand/delegatus/pull/2487
[#2488]: https://github.com/Latand/delegatus/pull/2488
[#2489]: https://github.com/Latand/delegatus/pull/2489
[#2490]: https://github.com/Latand/delegatus/pull/2490
[#2491]: https://github.com/Latand/delegatus/pull/2491
[#2492]: https://github.com/Latand/delegatus/pull/2492
[#2493]: https://github.com/Latand/delegatus/pull/2493
[#2494]: https://github.com/Latand/delegatus/pull/2494
[#2495]: https://github.com/Latand/delegatus/pull/2495
[#2496]: https://github.com/Latand/delegatus/issues/2496
[#2498]: https://github.com/Latand/delegatus/pull/2498
[#2499]: https://github.com/Latand/delegatus/pull/2499
[#2500]: https://github.com/Latand/delegatus/pull/2500
[#2501]: https://github.com/Latand/delegatus/pull/2501
[#2503]: https://github.com/Latand/delegatus/pull/2503
[#2504]: https://github.com/Latand/delegatus/pull/2504
[#2505]: https://github.com/Latand/delegatus/pull/2505
[#2506]: https://github.com/Latand/delegatus/pull/2506
[#2507]: https://github.com/Latand/delegatus/pull/2507
[#2508]: https://github.com/Latand/delegatus/pull/2508
[#2509]: https://github.com/Latand/delegatus/pull/2509
[#2510]: https://github.com/Latand/delegatus/pull/2510
[#2513]: https://github.com/Latand/delegatus/pull/2513
[#2520]: https://github.com/Latand/delegatus/pull/2520
[#2522]: https://github.com/Latand/delegatus/pull/2522
[#2524]: https://github.com/Latand/delegatus/pull/2524
[#2526]: https://github.com/Latand/delegatus/pull/2526
[#2527]: https://github.com/Latand/delegatus/pull/2527
[#2528]: https://github.com/Latand/delegatus/pull/2528
[#2531]: https://github.com/Latand/delegatus/pull/2531
[#2532]: https://github.com/Latand/delegatus/pull/2532
[#2533]: https://github.com/Latand/delegatus/pull/2533
[#2534]: https://github.com/Latand/delegatus/pull/2534
[#2535]: https://github.com/Latand/delegatus/pull/2535
[#2536]: https://github.com/Latand/delegatus/pull/2536
[#2546]: https://github.com/Latand/delegatus/pull/2546
[#2550]: https://github.com/Latand/delegatus/pull/2550
[#2517]: https://github.com/Latand/delegatus/pull/2517
[#2530]: https://github.com/Latand/delegatus/pull/2530
[#2545]: https://github.com/Latand/delegatus/pull/2545
[#2549]: https://github.com/Latand/delegatus/pull/2549
[#2553]: https://github.com/Latand/delegatus/pull/2553
[#2554]: https://github.com/Latand/delegatus/pull/2554
[#2556]: https://github.com/Latand/delegatus/pull/2556
[#2560]: https://github.com/Latand/delegatus/pull/2560
[#2569]: https://github.com/Latand/delegatus/pull/2569
[#2540]: https://github.com/Latand/delegatus/pull/2540
[#2544]: https://github.com/Latand/delegatus/pull/2544
[#2557]: https://github.com/Latand/delegatus/pull/2557
[#2561]: https://github.com/Latand/delegatus/pull/2561
[#2562]: https://github.com/Latand/delegatus/pull/2562
[#2563]: https://github.com/Latand/delegatus/pull/2563
[#2565]: https://github.com/Latand/delegatus/pull/2565
[#2567]: https://github.com/Latand/delegatus/pull/2567
[#2573]: https://github.com/Latand/delegatus/pull/2573
[#2574]: https://github.com/Latand/delegatus/pull/2574
[#2575]: https://github.com/Latand/delegatus/pull/2575
[#2578]: https://github.com/Latand/delegatus/pull/2578
[#2579]: https://github.com/Latand/delegatus/pull/2579
[#2581]: https://github.com/Latand/delegatus/pull/2581
[#2582]: https://github.com/Latand/delegatus/pull/2582
[#2589]: https://github.com/Latand/delegatus/pull/2589
[#2590]: https://github.com/Latand/delegatus/pull/2590
[#2462]: https://github.com/Latand/delegatus/pull/2462
[#2511]: https://github.com/Latand/delegatus/pull/2511
[#2529]: https://github.com/Latand/delegatus/pull/2529
[#2537]: https://github.com/Latand/delegatus/pull/2537
[#2559]: https://github.com/Latand/delegatus/pull/2559
[#2568]: https://github.com/Latand/delegatus/pull/2568
[#2570]: https://github.com/Latand/delegatus/pull/2570
[#2571]: https://github.com/Latand/delegatus/pull/2571
[#2572]: https://github.com/Latand/delegatus/pull/2572
[#2587]: https://github.com/Latand/delegatus/pull/2587
[#2592]: https://github.com/Latand/delegatus/pull/2592
[#2597]: https://github.com/Latand/delegatus/pull/2597
[#2598]: https://github.com/Latand/delegatus/pull/2598
[#2599]: https://github.com/Latand/delegatus/pull/2599
[#2600]: https://github.com/Latand/delegatus/pull/2600
[#2601]: https://github.com/Latand/delegatus/pull/2601
[#2602]: https://github.com/Latand/delegatus/pull/2602
[#2604]: https://github.com/Latand/delegatus/pull/2604
[#2605]: https://github.com/Latand/delegatus/pull/2605
[#2606]: https://github.com/Latand/delegatus/pull/2606
[#2607]: https://github.com/Latand/delegatus/pull/2607
[#2608]: https://github.com/Latand/delegatus/pull/2608
[#2609]: https://github.com/Latand/delegatus/pull/2609
[#2610]: https://github.com/Latand/delegatus/pull/2610
[#2611]: https://github.com/Latand/delegatus/pull/2611
[#2612]: https://github.com/Latand/delegatus/pull/2612
[#2615]: https://github.com/Latand/delegatus/pull/2615
[#2617]: https://github.com/Latand/delegatus/pull/2617
[#2622]: https://github.com/Latand/delegatus/pull/2622
[#2623]: https://github.com/Latand/delegatus/pull/2623
[#2624]: https://github.com/Latand/delegatus/pull/2624
[#2627]: https://github.com/Latand/delegatus/pull/2627
[#2632]: https://github.com/Latand/delegatus/pull/2632
[#2635]: https://github.com/Latand/delegatus/pull/2635
[#2636]: https://github.com/Latand/delegatus/pull/2636
[#2638]: https://github.com/Latand/delegatus/pull/2638
[#2639]: https://github.com/Latand/delegatus/pull/2639
[#2642]: https://github.com/Latand/delegatus/pull/2642
[#2644]: https://github.com/Latand/delegatus/pull/2644
[#2645]: https://github.com/Latand/delegatus/pull/2645
[#2646]: https://github.com/Latand/delegatus/pull/2646
[#2651]: https://github.com/Latand/delegatus/pull/2651
[#2652]: https://github.com/Latand/delegatus/pull/2652
[#2653]: https://github.com/Latand/delegatus/pull/2653
[#2654]: https://github.com/Latand/delegatus/pull/2654
[#2655]: https://github.com/Latand/delegatus/pull/2655
[#2656]: https://github.com/Latand/delegatus/pull/2656
[#2658]: https://github.com/Latand/delegatus/pull/2658
[#2659]: https://github.com/Latand/delegatus/pull/2659
[#2660]: https://github.com/Latand/delegatus/pull/2660
[#2661]: https://github.com/Latand/delegatus/pull/2661
[#2664]: https://github.com/Latand/delegatus/pull/2664
[#2665]: https://github.com/Latand/delegatus/pull/2665
[#2666]: https://github.com/Latand/delegatus/pull/2666
[#2667]: https://github.com/Latand/delegatus/pull/2667
[#2668]: https://github.com/Latand/delegatus/pull/2668
[#2669]: https://github.com/Latand/delegatus/pull/2669
[#2670]: https://github.com/Latand/delegatus/pull/2670
[#2672]: https://github.com/Latand/delegatus/pull/2672
[#2673]: https://github.com/Latand/delegatus/pull/2673
[#2674]: https://github.com/Latand/delegatus/pull/2674
[#2675]: https://github.com/Latand/delegatus/pull/2675
[#2676]: https://github.com/Latand/delegatus/pull/2676
[#2677]: https://github.com/Latand/delegatus/pull/2677
[#2678]: https://github.com/Latand/delegatus/pull/2678
[#2679]: https://github.com/Latand/delegatus/pull/2679
[#2680]: https://github.com/Latand/delegatus/pull/2680
[#2681]: https://github.com/Latand/delegatus/pull/2681
[#2683]: https://github.com/Latand/delegatus/pull/2683
[#2555]: https://github.com/Latand/delegatus/pull/2555
[#2634]: https://github.com/Latand/delegatus/pull/2634
[#2682]: https://github.com/Latand/delegatus/pull/2682
[#2684]: https://github.com/Latand/delegatus/pull/2684
[#2685]: https://github.com/Latand/delegatus/pull/2685
[#2686]: https://github.com/Latand/delegatus/pull/2686
[#2687]: https://github.com/Latand/delegatus/pull/2687
[#2688]: https://github.com/Latand/delegatus/pull/2688
[#2689]: https://github.com/Latand/delegatus/pull/2689
[#2690]: https://github.com/Latand/delegatus/pull/2690
[#2691]: https://github.com/Latand/delegatus/pull/2691
[#2692]: https://github.com/Latand/delegatus/pull/2692
[#2693]: https://github.com/Latand/delegatus/pull/2693
[#2694]: https://github.com/Latand/delegatus/pull/2694
[#2696]: https://github.com/Latand/delegatus/pull/2696
[#2697]: https://github.com/Latand/delegatus/pull/2697
[#2698]: https://github.com/Latand/delegatus/pull/2698
[#2699]: https://github.com/Latand/delegatus/pull/2699
[#2700]: https://github.com/Latand/delegatus/pull/2700
[#2701]: https://github.com/Latand/delegatus/pull/2701
[#2702]: https://github.com/Latand/delegatus/pull/2702
[#2704]: https://github.com/Latand/delegatus/pull/2704
[#2705]: https://github.com/Latand/delegatus/pull/2705
[#2706]: https://github.com/Latand/delegatus/pull/2706
[#2707]: https://github.com/Latand/delegatus/pull/2707
[#2708]: https://github.com/Latand/delegatus/pull/2708
[#2709]: https://github.com/Latand/delegatus/pull/2709
[#2710]: https://github.com/Latand/delegatus/pull/2710
[#2711]: https://github.com/Latand/delegatus/pull/2711
[#2712]: https://github.com/Latand/delegatus/pull/2712
[#2713]: https://github.com/Latand/delegatus/pull/2713
[#2714]: https://github.com/Latand/delegatus/pull/2714
[#2715]: https://github.com/Latand/delegatus/pull/2715
[#2716]: https://github.com/Latand/delegatus/pull/2716
[#2717]: https://github.com/Latand/delegatus/pull/2717
[#2718]: https://github.com/Latand/delegatus/pull/2718
[#2719]: https://github.com/Latand/delegatus/pull/2719
[#2720]: https://github.com/Latand/delegatus/pull/2720
[#2721]: https://github.com/Latand/delegatus/pull/2721
[#2722]: https://github.com/Latand/delegatus/pull/2722
[#2723]: https://github.com/Latand/delegatus/pull/2723
[#2724]: https://github.com/Latand/delegatus/pull/2724
[#2725]: https://github.com/Latand/delegatus/pull/2725
[#2726]: https://github.com/Latand/delegatus/pull/2726
[#2727]: https://github.com/Latand/delegatus/pull/2727
[#2729]: https://github.com/Latand/delegatus/pull/2729
[#2730]: https://github.com/Latand/delegatus/pull/2730
[#2731]: https://github.com/Latand/delegatus/pull/2731
[#2732]: https://github.com/Latand/delegatus/pull/2732
[#2733]: https://github.com/Latand/delegatus/pull/2733
[#2734]: https://github.com/Latand/delegatus/pull/2734
[#2735]: https://github.com/Latand/delegatus/pull/2735
[#2736]: https://github.com/Latand/delegatus/pull/2736
[#2737]: https://github.com/Latand/delegatus/pull/2737
[#2740]: https://github.com/Latand/delegatus/pull/2740
[#2743]: https://github.com/Latand/delegatus/pull/2743
[#2744]: https://github.com/Latand/delegatus/pull/2744
[#2746]: https://github.com/Latand/delegatus/pull/2746
[#2747]: https://github.com/Latand/delegatus/pull/2747
[#2748]: https://github.com/Latand/delegatus/pull/2748
[#2749]: https://github.com/Latand/delegatus/pull/2749
[#2750]: https://github.com/Latand/delegatus/pull/2750
[#2751]: https://github.com/Latand/delegatus/pull/2751
[#2752]: https://github.com/Latand/delegatus/pull/2752
[#2753]: https://github.com/Latand/delegatus/pull/2753
[#2754]: https://github.com/Latand/delegatus/pull/2754
[#2755]: https://github.com/Latand/delegatus/pull/2755
[#2756]: https://github.com/Latand/delegatus/pull/2756
[#2757]: https://github.com/Latand/delegatus/pull/2757
[#2758]: https://github.com/Latand/delegatus/pull/2758
[#2759]: https://github.com/Latand/delegatus/pull/2759
[#2762]: https://github.com/Latand/delegatus/pull/2762
[#2763]: https://github.com/Latand/delegatus/pull/2763
[#2764]: https://github.com/Latand/delegatus/pull/2764
[#2765]: https://github.com/Latand/delegatus/pull/2765
[#2766]: https://github.com/Latand/delegatus/pull/2766
[#2767]: https://github.com/Latand/delegatus/pull/2767
[#2768]: https://github.com/Latand/delegatus/pull/2768
[#2769]: https://github.com/Latand/delegatus/pull/2769
[#2770]: https://github.com/Latand/delegatus/pull/2770
[#2771]: https://github.com/Latand/delegatus/pull/2771
[#2772]: https://github.com/Latand/delegatus/pull/2772
[#2773]: https://github.com/Latand/delegatus/pull/2773
[#2774]: https://github.com/Latand/delegatus/pull/2774
[#2775]: https://github.com/Latand/delegatus/pull/2775
[#2776]: https://github.com/Latand/delegatus/pull/2776
[#2777]: https://github.com/Latand/delegatus/pull/2777
[#2778]: https://github.com/Latand/delegatus/pull/2778
[#2779]: https://github.com/Latand/delegatus/pull/2779
[#2780]: https://github.com/Latand/delegatus/pull/2780
[#2782]: https://github.com/Latand/delegatus/pull/2782
[#2783]: https://github.com/Latand/delegatus/pull/2783
[#2784]: https://github.com/Latand/delegatus/pull/2784
[#2785]: https://github.com/Latand/delegatus/pull/2785
[#2786]: https://github.com/Latand/delegatus/pull/2786
[#2787]: https://github.com/Latand/delegatus/pull/2787
[#2788]: https://github.com/Latand/delegatus/pull/2788
[#2789]: https://github.com/Latand/delegatus/pull/2789
[#2792]: https://github.com/Latand/delegatus/pull/2792
[#2793]: https://github.com/Latand/delegatus/pull/2793
[#2794]: https://github.com/Latand/delegatus/pull/2794
[#2795]: https://github.com/Latand/delegatus/pull/2795
[#2796]: https://github.com/Latand/delegatus/pull/2796
[#2797]: https://github.com/Latand/delegatus/pull/2797
[#2798]: https://github.com/Latand/delegatus/pull/2798
[#2799]: https://github.com/Latand/delegatus/pull/2799
[#2800]: https://github.com/Latand/delegatus/pull/2800
[#2801]: https://github.com/Latand/delegatus/pull/2801
[#2802]: https://github.com/Latand/delegatus/pull/2802
[#2803]: https://github.com/Latand/delegatus/pull/2803
[#2804]: https://github.com/Latand/delegatus/pull/2804
[#2805]: https://github.com/Latand/delegatus/pull/2805
[#2806]: https://github.com/Latand/delegatus/pull/2806
[#2807]: https://github.com/Latand/delegatus/pull/2807
[#2809]: https://github.com/Latand/delegatus/pull/2809
[#2810]: https://github.com/Latand/delegatus/pull/2810
[#2811]: https://github.com/Latand/delegatus/pull/2811
[#2813]: https://github.com/Latand/delegatus/pull/2813
[#2814]: https://github.com/Latand/delegatus/pull/2814
[#2815]: https://github.com/Latand/delegatus/pull/2815
[#2816]: https://github.com/Latand/delegatus/pull/2816
[#2817]: https://github.com/Latand/delegatus/pull/2817
[#2818]: https://github.com/Latand/delegatus/pull/2818
[#2819]: https://github.com/Latand/delegatus/pull/2819
[#2821]: https://github.com/Latand/delegatus/pull/2821
[#2822]: https://github.com/Latand/delegatus/pull/2822
[#2823]: https://github.com/Latand/delegatus/pull/2823
[#2825]: https://github.com/Latand/delegatus/pull/2825
[#2826]: https://github.com/Latand/delegatus/pull/2826
[#2828]: https://github.com/Latand/delegatus/pull/2828
[#2831]: https://github.com/Latand/delegatus/pull/2831
[#2832]: https://github.com/Latand/delegatus/pull/2832
[#2833]: https://github.com/Latand/delegatus/pull/2833
[#2835]: https://github.com/Latand/delegatus/pull/2835
[#2836]: https://github.com/Latand/delegatus/pull/2836
[#2837]: https://github.com/Latand/delegatus/pull/2837
[#2839]: https://github.com/Latand/delegatus/pull/2839
[#2840]: https://github.com/Latand/delegatus/pull/2840
[#2841]: https://github.com/Latand/delegatus/pull/2841
[#2842]: https://github.com/Latand/delegatus/pull/2842
[#2844]: https://github.com/Latand/delegatus/pull/2844
[#2845]: https://github.com/Latand/delegatus/pull/2845
[#2847]: https://github.com/Latand/delegatus/pull/2847
[#2848]: https://github.com/Latand/delegatus/pull/2848
[#2849]: https://github.com/Latand/delegatus/pull/2849
[#2850]: https://github.com/Latand/delegatus/pull/2850
[#2851]: https://github.com/Latand/delegatus/pull/2851
[#2854]: https://github.com/Latand/delegatus/pull/2854
[#2856]: https://github.com/Latand/delegatus/pull/2856
[#2858]: https://github.com/Latand/delegatus/pull/2858
[#2863]: https://github.com/Latand/delegatus/pull/2863
[#2864]: https://github.com/Latand/delegatus/pull/2864
[#2865]: https://github.com/Latand/delegatus/pull/2865
[#2868]: https://github.com/Latand/delegatus/pull/2868
[#2869]: https://github.com/Latand/delegatus/pull/2869
[#2870]: https://github.com/Latand/delegatus/pull/2870
[#2871]: https://github.com/Latand/delegatus/pull/2871
[#2873]: https://github.com/Latand/delegatus/pull/2873
[#2877]: https://github.com/Latand/delegatus/pull/2877
[#2878]: https://github.com/Latand/delegatus/pull/2878
[#2880]: https://github.com/Latand/delegatus/pull/2880
[#2884]: https://github.com/Latand/delegatus/pull/2884
[#2892]: https://github.com/Latand/delegatus/pull/2892
[#2893]: https://github.com/Latand/delegatus/pull/2893
[#2898]: https://github.com/Latand/delegatus/pull/2898
[#2899]: https://github.com/Latand/delegatus/pull/2899
[#2900]: https://github.com/Latand/delegatus/pull/2900
[#2901]: https://github.com/Latand/delegatus/pull/2901
[#2902]: https://github.com/Latand/delegatus/pull/2902
[#2905]: https://github.com/Latand/delegatus/pull/2905
[#2906]: https://github.com/Latand/delegatus/pull/2906
[#2907]: https://github.com/Latand/delegatus/pull/2907
[#2910]: https://github.com/Latand/delegatus/pull/2910
[#2911]: https://github.com/Latand/delegatus/pull/2911
[#2912]: https://github.com/Latand/delegatus/pull/2912
[#2913]: https://github.com/Latand/delegatus/pull/2913
[#2914]: https://github.com/Latand/delegatus/pull/2914
[#2915]: https://github.com/Latand/delegatus/pull/2915
[#2916]: https://github.com/Latand/delegatus/pull/2916
[#2917]: https://github.com/Latand/delegatus/pull/2917
[#2919]: https://github.com/Latand/delegatus/pull/2919
[#2921]: https://github.com/Latand/delegatus/pull/2921
[#2922]: https://github.com/Latand/delegatus/pull/2922
[#2923]: https://github.com/Latand/delegatus/pull/2923
[#2924]: https://github.com/Latand/delegatus/pull/2924
[#2931]: https://github.com/Latand/delegatus/pull/2931
[#2932]: https://github.com/Latand/delegatus/pull/2932
[#2933]: https://github.com/Latand/delegatus/pull/2933
[#2935]: https://github.com/Latand/delegatus/pull/2935
[#2936]: https://github.com/Latand/delegatus/pull/2936
[#2937]: https://github.com/Latand/delegatus/pull/2937
[#2939]: https://github.com/Latand/delegatus/pull/2939
[#2940]: https://github.com/Latand/delegatus/pull/2940
[#2941]: https://github.com/Latand/delegatus/pull/2941
[#2942]: https://github.com/Latand/delegatus/pull/2942
[#2943]: https://github.com/Latand/delegatus/pull/2943
[#2944]: https://github.com/Latand/delegatus/pull/2944
[#2945]: https://github.com/Latand/delegatus/pull/2945
[#2946]: https://github.com/Latand/delegatus/pull/2946
[#2947]: https://github.com/Latand/delegatus/pull/2947
[#2950]: https://github.com/Latand/delegatus/pull/2950
[#2951]: https://github.com/Latand/delegatus/pull/2951
[#2952]: https://github.com/Latand/delegatus/pull/2952
[#2953]: https://github.com/Latand/delegatus/pull/2953
[#2954]: https://github.com/Latand/delegatus/pull/2954
[#2955]: https://github.com/Latand/delegatus/pull/2955
[#2956]: https://github.com/Latand/delegatus/pull/2956
[#2957]: https://github.com/Latand/delegatus/pull/2957
[#2958]: https://github.com/Latand/delegatus/pull/2958
[#2959]: https://github.com/Latand/delegatus/pull/2959
[#2960]: https://github.com/Latand/delegatus/pull/2960
[#2961]: https://github.com/Latand/delegatus/pull/2961
[#2963]: https://github.com/Latand/delegatus/pull/2963
[#2964]: https://github.com/Latand/delegatus/pull/2964
[#2965]: https://github.com/Latand/delegatus/pull/2965
[#2966]: https://github.com/Latand/delegatus/pull/2966
[#2969]: https://github.com/Latand/delegatus/pull/2969
[#2970]: https://github.com/Latand/delegatus/pull/2970
[#2977]: https://github.com/Latand/delegatus/pull/2977
[#2978]: https://github.com/Latand/delegatus/pull/2978
[#2979]: https://github.com/Latand/delegatus/pull/2979
[#2980]: https://github.com/Latand/delegatus/pull/2980
[#2981]: https://github.com/Latand/delegatus/pull/2981
[#2983]: https://github.com/Latand/delegatus/pull/2983
[#2984]: https://github.com/Latand/delegatus/pull/2984
[#2986]: https://github.com/Latand/delegatus/pull/2986
[#2987]: https://github.com/Latand/delegatus/pull/2987
[#2989]: https://github.com/Latand/delegatus/pull/2989
[#2990]: https://github.com/Latand/delegatus/pull/2990
[#2992]: https://github.com/Latand/delegatus/pull/2992
[#2994]: https://github.com/Latand/delegatus/pull/2994
[#2998]: https://github.com/Latand/delegatus/pull/2998
[#2999]: https://github.com/Latand/delegatus/pull/2999
[#3000]: https://github.com/Latand/delegatus/pull/3000
[#3001]: https://github.com/Latand/delegatus/pull/3001
[#3002]: https://github.com/Latand/delegatus/pull/3002
[#3003]: https://github.com/Latand/delegatus/pull/3003
[#3004]: https://github.com/Latand/delegatus/pull/3004
[#3005]: https://github.com/Latand/delegatus/pull/3005
[#3006]: https://github.com/Latand/delegatus/pull/3006
[#2930]: https://github.com/Latand/delegatus/pull/2930
[#2962]: https://github.com/Latand/delegatus/pull/2962
[#2985]: https://github.com/Latand/delegatus/pull/2985
[#2995]: https://github.com/Latand/delegatus/pull/2995
[#3009]: https://github.com/Latand/delegatus/pull/3009
[#3011]: https://github.com/Latand/delegatus/pull/3011
[#3012]: https://github.com/Latand/delegatus/pull/3012
[#3013]: https://github.com/Latand/delegatus/pull/3013
[#3014]: https://github.com/Latand/delegatus/pull/3014
[#3015]: https://github.com/Latand/delegatus/pull/3015
[#3016]: https://github.com/Latand/delegatus/pull/3016
[#3017]: https://github.com/Latand/delegatus/pull/3017
[#3018]: https://github.com/Latand/delegatus/pull/3018
[#3020]: https://github.com/Latand/delegatus/pull/3020
[#3021]: https://github.com/Latand/delegatus/pull/3021
[#3022]: https://github.com/Latand/delegatus/pull/3022
[#3023]: https://github.com/Latand/delegatus/pull/3023
[#3024]: https://github.com/Latand/delegatus/pull/3024
[#3025]: https://github.com/Latand/delegatus/pull/3025
[#3026]: https://github.com/Latand/delegatus/pull/3026
[#3027]: https://github.com/Latand/delegatus/pull/3027
[#3028]: https://github.com/Latand/delegatus/pull/3028
[#3029]: https://github.com/Latand/delegatus/pull/3029
[#3030]: https://github.com/Latand/delegatus/pull/3030
[#3032]: https://github.com/Latand/delegatus/pull/3032
[#3033]: https://github.com/Latand/delegatus/pull/3033
[#3034]: https://github.com/Latand/delegatus/pull/3034
[#3035]: https://github.com/Latand/delegatus/pull/3035
[#3036]: https://github.com/Latand/delegatus/pull/3036
[#3038]: https://github.com/Latand/delegatus/pull/3038
[#3039]: https://github.com/Latand/delegatus/pull/3039
[#3040]: https://github.com/Latand/delegatus/pull/3040
[#3041]: https://github.com/Latand/delegatus/pull/3041
[#3042]: https://github.com/Latand/delegatus/pull/3042
[#3043]: https://github.com/Latand/delegatus/pull/3043
[#3044]: https://github.com/Latand/delegatus/pull/3044
[#3045]: https://github.com/Latand/delegatus/pull/3045
[#3046]: https://github.com/Latand/delegatus/pull/3046
[#3047]: https://github.com/Latand/delegatus/pull/3047
[#3048]: https://github.com/Latand/delegatus/pull/3048
[#3049]: https://github.com/Latand/delegatus/pull/3049
[#3050]: https://github.com/Latand/delegatus/pull/3050
[#3051]: https://github.com/Latand/delegatus/pull/3051
[#3052]: https://github.com/Latand/delegatus/pull/3052
[#3053]: https://github.com/Latand/delegatus/pull/3053
[#3055]: https://github.com/Latand/delegatus/pull/3055
[#3056]: https://github.com/Latand/delegatus/pull/3056
[#3057]: https://github.com/Latand/delegatus/pull/3057
[#3058]: https://github.com/Latand/delegatus/pull/3058
[#3059]: https://github.com/Latand/delegatus/pull/3059
[#3060]: https://github.com/Latand/delegatus/pull/3060
[#3061]: https://github.com/Latand/delegatus/pull/3061
[#3062]: https://github.com/Latand/delegatus/pull/3062
[#3063]: https://github.com/Latand/delegatus/pull/3063
[#3064]: https://github.com/Latand/delegatus/pull/3064
[#3065]: https://github.com/Latand/delegatus/pull/3065
[#3067]: https://github.com/Latand/delegatus/pull/3067
[#3068]: https://github.com/Latand/delegatus/pull/3068
[#3069]: https://github.com/Latand/delegatus/pull/3069
[#3070]: https://github.com/Latand/delegatus/pull/3070
[#3071]: https://github.com/Latand/delegatus/pull/3071
[#3075]: https://github.com/Latand/delegatus/pull/3075
[#3076]: https://github.com/Latand/delegatus/pull/3076
[#3078]: https://github.com/Latand/delegatus/pull/3078
[#3079]: https://github.com/Latand/delegatus/pull/3079
[#3080]: https://github.com/Latand/delegatus/pull/3080
[#3081]: https://github.com/Latand/delegatus/pull/3081
[#3082]: https://github.com/Latand/delegatus/pull/3082
[#3083]: https://github.com/Latand/delegatus/pull/3083
[#3085]: https://github.com/Latand/delegatus/pull/3085
[#3086]: https://github.com/Latand/delegatus/pull/3086
[#3089]: https://github.com/Latand/delegatus/pull/3089
[#3090]: https://github.com/Latand/delegatus/pull/3090
[#3091]: https://github.com/Latand/delegatus/pull/3091
[#3092]: https://github.com/Latand/delegatus/pull/3092
[#3097]: https://github.com/Latand/delegatus/pull/3097
[#3099]: https://github.com/Latand/delegatus/pull/3099
[#3093]: https://github.com/Latand/delegatus/pull/3093
[#3095]: https://github.com/Latand/delegatus/pull/3095
[#3096]: https://github.com/Latand/delegatus/pull/3096
[#3098]: https://github.com/Latand/delegatus/pull/3098
[#3100]: https://github.com/Latand/delegatus/pull/3100
[#3101]: https://github.com/Latand/delegatus/pull/3101
[#3102]: https://github.com/Latand/delegatus/pull/3102
[#3103]: https://github.com/Latand/delegatus/pull/3103
[#3104]: https://github.com/Latand/delegatus/pull/3104
[#3105]: https://github.com/Latand/delegatus/pull/3105
[#3106]: https://github.com/Latand/delegatus/pull/3106
[#3107]: https://github.com/Latand/delegatus/pull/3107
[#3108]: https://github.com/Latand/delegatus/pull/3108
[#3109]: https://github.com/Latand/delegatus/pull/3109
[#3111]: https://github.com/Latand/delegatus/pull/3111
[#3112]: https://github.com/Latand/delegatus/pull/3112
[#3113]: https://github.com/Latand/delegatus/pull/3113
[#3114]: https://github.com/Latand/delegatus/pull/3114
[#3115]: https://github.com/Latand/delegatus/pull/3115
[#3116]: https://github.com/Latand/delegatus/pull/3116
[#3117]: https://github.com/Latand/delegatus/pull/3117
[#3118]: https://github.com/Latand/delegatus/pull/3118
[#3119]: https://github.com/Latand/delegatus/pull/3119
[#3120]: https://github.com/Latand/delegatus/pull/3120
[#3121]: https://github.com/Latand/delegatus/pull/3121
[#3122]: https://github.com/Latand/delegatus/pull/3122
[#3123]: https://github.com/Latand/delegatus/pull/3123
[#3124]: https://github.com/Latand/delegatus/pull/3124
[#3127]: https://github.com/Latand/delegatus/pull/3127
[#3110]: https://github.com/Latand/delegatus/pull/3110
[#3125]: https://github.com/Latand/delegatus/pull/3125
[#3126]: https://github.com/Latand/delegatus/pull/3126
[#3128]: https://github.com/Latand/delegatus/pull/3128
[#3129]: https://github.com/Latand/delegatus/pull/3129
[#3130]: https://github.com/Latand/delegatus/pull/3130
[#3132]: https://github.com/Latand/delegatus/pull/3132
[#3133]: https://github.com/Latand/delegatus/pull/3133
[#3134]: https://github.com/Latand/delegatus/pull/3134
[#3135]: https://github.com/Latand/delegatus/pull/3135
[#3136]: https://github.com/Latand/delegatus/pull/3136
[#3137]: https://github.com/Latand/delegatus/pull/3137
[#3138]: https://github.com/Latand/delegatus/pull/3138
[#3139]: https://github.com/Latand/delegatus/pull/3139
[#3140]: https://github.com/Latand/delegatus/pull/3140
[#3141]: https://github.com/Latand/delegatus/pull/3141
[#3142]: https://github.com/Latand/delegatus/pull/3142
[#3143]: https://github.com/Latand/delegatus/pull/3143
[#3144]: https://github.com/Latand/delegatus/pull/3144
[#3145]: https://github.com/Latand/delegatus/pull/3145
[#3146]: https://github.com/Latand/delegatus/pull/3146
[#3147]: https://github.com/Latand/delegatus/pull/3147
[#3148]: https://github.com/Latand/delegatus/pull/3148
[#3149]: https://github.com/Latand/delegatus/pull/3149
[#3150]: https://github.com/Latand/delegatus/pull/3150
[#3151]: https://github.com/Latand/delegatus/pull/3151
[#3152]: https://github.com/Latand/delegatus/pull/3152
[#3153]: https://github.com/Latand/delegatus/pull/3153
[#3154]: https://github.com/Latand/delegatus/pull/3154
[#3155]: https://github.com/Latand/delegatus/pull/3155
[#3156]: https://github.com/Latand/delegatus/pull/3156
[#3157]: https://github.com/Latand/delegatus/pull/3157
[#3159]: https://github.com/Latand/delegatus/pull/3159
[#3160]: https://github.com/Latand/delegatus/pull/3160
[#3161]: https://github.com/Latand/delegatus/pull/3161
[#3162]: https://github.com/Latand/delegatus/pull/3162
[#3164]: https://github.com/Latand/delegatus/pull/3164
[#3165]: https://github.com/Latand/delegatus/pull/3165
[#3166]: https://github.com/Latand/delegatus/pull/3166
[#3168]: https://github.com/Latand/delegatus/pull/3168
[#3169]: https://github.com/Latand/delegatus/pull/3169
[#3170]: https://github.com/Latand/delegatus/pull/3170
[#3171]: https://github.com/Latand/delegatus/pull/3171
[#3172]: https://github.com/Latand/delegatus/pull/3172
[#3173]: https://github.com/Latand/delegatus/pull/3173
[#3174]: https://github.com/Latand/delegatus/pull/3174
[#3175]: https://github.com/Latand/delegatus/pull/3175
[#3176]: https://github.com/Latand/delegatus/pull/3176
[#3177]: https://github.com/Latand/delegatus/pull/3177
[#3178]: https://github.com/Latand/delegatus/pull/3178
[#3179]: https://github.com/Latand/delegatus/pull/3179
[#3180]: https://github.com/Latand/delegatus/pull/3180
[#3181]: https://github.com/Latand/delegatus/pull/3181
[#3182]: https://github.com/Latand/delegatus/pull/3182
[#3183]: https://github.com/Latand/delegatus/pull/3183
[#3184]: https://github.com/Latand/delegatus/pull/3184
[#3185]: https://github.com/Latand/delegatus/pull/3185
[#3186]: https://github.com/Latand/delegatus/pull/3186
[#3187]: https://github.com/Latand/delegatus/pull/3187
[#3188]: https://github.com/Latand/delegatus/pull/3188
[#3189]: https://github.com/Latand/delegatus/pull/3189
[#3190]: https://github.com/Latand/delegatus/pull/3190
[#3191]: https://github.com/Latand/delegatus/pull/3191
[#3192]: https://github.com/Latand/delegatus/pull/3192
[#3193]: https://github.com/Latand/delegatus/pull/3193
[#3194]: https://github.com/Latand/delegatus/pull/3194
[#3195]: https://github.com/Latand/delegatus/pull/3195
[#3197]: https://github.com/Latand/delegatus/pull/3197
[#3198]: https://github.com/Latand/delegatus/pull/3198
[#3199]: https://github.com/Latand/delegatus/pull/3199
[#3201]: https://github.com/Latand/delegatus/pull/3201
[#3202]: https://github.com/Latand/delegatus/pull/3202
[#3203]: https://github.com/Latand/delegatus/pull/3203
[#3204]: https://github.com/Latand/delegatus/pull/3204
[#3206]: https://github.com/Latand/delegatus/pull/3206
[#3208]: https://github.com/Latand/delegatus/pull/3208
[#3209]: https://github.com/Latand/delegatus/pull/3209
[#3211]: https://github.com/Latand/delegatus/pull/3211
[#3213]: https://github.com/Latand/delegatus/pull/3213
[#3216]: https://github.com/Latand/delegatus/pull/3216
[#3217]: https://github.com/Latand/delegatus/pull/3217
[#3218]: https://github.com/Latand/delegatus/pull/3218
[#3220]: https://github.com/Latand/delegatus/pull/3220
[#3221]: https://github.com/Latand/delegatus/pull/3221
[#3196]: https://github.com/Latand/delegatus/pull/3196
[#3200]: https://github.com/Latand/delegatus/pull/3200
[#3207]: https://github.com/Latand/delegatus/pull/3207
[#3210]: https://github.com/Latand/delegatus/pull/3210
[#3212]: https://github.com/Latand/delegatus/pull/3212
[#3214]: https://github.com/Latand/delegatus/pull/3214
[#3215]: https://github.com/Latand/delegatus/pull/3215
[#3219]: https://github.com/Latand/delegatus/pull/3219
[#3223]: https://github.com/Latand/delegatus/pull/3223
[#3227]: https://github.com/Latand/delegatus/pull/3227
[#3228]: https://github.com/Latand/delegatus/pull/3228
[#3229]: https://github.com/Latand/delegatus/pull/3229
[#3230]: https://github.com/Latand/delegatus/pull/3230
[#3231]: https://github.com/Latand/delegatus/pull/3231
[#3232]: https://github.com/Latand/delegatus/pull/3232
[#3233]: https://github.com/Latand/delegatus/pull/3233
[#3234]: https://github.com/Latand/delegatus/pull/3234
[#3235]: https://github.com/Latand/delegatus/pull/3235
[#3236]: https://github.com/Latand/delegatus/pull/3236
[#3237]: https://github.com/Latand/delegatus/pull/3237
[#3238]: https://github.com/Latand/delegatus/pull/3238
[#3239]: https://github.com/Latand/delegatus/pull/3239
[#3240]: https://github.com/Latand/delegatus/pull/3240
[#3241]: https://github.com/Latand/delegatus/pull/3241
[#3242]: https://github.com/Latand/delegatus/pull/3242
[#3243]: https://github.com/Latand/delegatus/pull/3243
[#3244]: https://github.com/Latand/delegatus/pull/3244
[#3246]: https://github.com/Latand/delegatus/pull/3246
[#3247]: https://github.com/Latand/delegatus/pull/3247
[#3248]: https://github.com/Latand/delegatus/pull/3248
[#3249]: https://github.com/Latand/delegatus/pull/3249
[#3251]: https://github.com/Latand/delegatus/pull/3251
[#3253]: https://github.com/Latand/delegatus/pull/3253
[#3254]: https://github.com/Latand/delegatus/pull/3254
[#3255]: https://github.com/Latand/delegatus/pull/3255
[#3256]: https://github.com/Latand/delegatus/pull/3256
[#3257]: https://github.com/Latand/delegatus/pull/3257
[#3258]: https://github.com/Latand/delegatus/pull/3258
[#3259]: https://github.com/Latand/delegatus/pull/3259
[#3261]: https://github.com/Latand/delegatus/pull/3261
[#3262]: https://github.com/Latand/delegatus/pull/3262
[#3264]: https://github.com/Latand/delegatus/pull/3264
[#3266]: https://github.com/Latand/delegatus/pull/3266
[#3267]: https://github.com/Latand/delegatus/pull/3267
[#3268]: https://github.com/Latand/delegatus/pull/3268
[#3269]: https://github.com/Latand/delegatus/pull/3269
[#3270]: https://github.com/Latand/delegatus/pull/3270
[#3271]: https://github.com/Latand/delegatus/pull/3271
[#3272]: https://github.com/Latand/delegatus/pull/3272
[#3274]: https://github.com/Latand/delegatus/pull/3274
[#3275]: https://github.com/Latand/delegatus/pull/3275
[#3276]: https://github.com/Latand/delegatus/pull/3276
[#3277]: https://github.com/Latand/delegatus/pull/3277
[#3278]: https://github.com/Latand/delegatus/pull/3278
[#3279]: https://github.com/Latand/delegatus/pull/3279
[#3280]: https://github.com/Latand/delegatus/pull/3280
[#3281]: https://github.com/Latand/delegatus/pull/3281
[#3282]: https://github.com/Latand/delegatus/pull/3282
[#3283]: https://github.com/Latand/delegatus/pull/3283
[#3284]: https://github.com/Latand/delegatus/pull/3284
[#3285]: https://github.com/Latand/delegatus/pull/3285
[#3286]: https://github.com/Latand/delegatus/pull/3286
[#3288]: https://github.com/Latand/delegatus/pull/3288
[#3291]: https://github.com/Latand/delegatus/pull/3291
[#3292]: https://github.com/Latand/delegatus/pull/3292
[#3293]: https://github.com/Latand/delegatus/pull/3293
[#3294]: https://github.com/Latand/delegatus/pull/3294
[#3295]: https://github.com/Latand/delegatus/pull/3295
[#3296]: https://github.com/Latand/delegatus/pull/3296
[#3297]: https://github.com/Latand/delegatus/pull/3297
[#3299]: https://github.com/Latand/delegatus/pull/3299
[#3300]: https://github.com/Latand/delegatus/pull/3300
[#3301]: https://github.com/Latand/delegatus/pull/3301
[#3302]: https://github.com/Latand/delegatus/pull/3302
[#3303]: https://github.com/Latand/delegatus/pull/3303
[#3304]: https://github.com/Latand/delegatus/pull/3304
[#3305]: https://github.com/Latand/delegatus/pull/3305
[#3306]: https://github.com/Latand/delegatus/pull/3306
[#3307]: https://github.com/Latand/delegatus/pull/3307
[#3309]: https://github.com/Latand/delegatus/pull/3309
[#3310]: https://github.com/Latand/delegatus/pull/3310
[#3311]: https://github.com/Latand/delegatus/pull/3311
[#3312]: https://github.com/Latand/delegatus/pull/3312
[#3313]: https://github.com/Latand/delegatus/pull/3313
[#3315]: https://github.com/Latand/delegatus/pull/3315
[#3316]: https://github.com/Latand/delegatus/pull/3316
[#3317]: https://github.com/Latand/delegatus/pull/3317
[#3318]: https://github.com/Latand/delegatus/pull/3318
[#3319]: https://github.com/Latand/delegatus/pull/3319
[#3320]: https://github.com/Latand/delegatus/pull/3320
[#3321]: https://github.com/Latand/delegatus/pull/3321
[#3322]: https://github.com/Latand/delegatus/pull/3322
[#3323]: https://github.com/Latand/delegatus/pull/3323
[#3324]: https://github.com/Latand/delegatus/pull/3324
[#3325]: https://github.com/Latand/delegatus/pull/3325
[#3326]: https://github.com/Latand/delegatus/pull/3326
[#3327]: https://github.com/Latand/delegatus/pull/3327
[#3328]: https://github.com/Latand/delegatus/pull/3328
[#3329]: https://github.com/Latand/delegatus/pull/3329
[#3330]: https://github.com/Latand/delegatus/pull/3330
[#3331]: https://github.com/Latand/delegatus/pull/3331
[#3332]: https://github.com/Latand/delegatus/pull/3332
[#3334]: https://github.com/Latand/delegatus/pull/3334
[#3336]: https://github.com/Latand/delegatus/pull/3336
[#3337]: https://github.com/Latand/delegatus/pull/3337
[#3338]: https://github.com/Latand/delegatus/pull/3338
[#3339]: https://github.com/Latand/delegatus/pull/3339
[#3340]: https://github.com/Latand/delegatus/pull/3340
[#3341]: https://github.com/Latand/delegatus/pull/3341
[#3342]: https://github.com/Latand/delegatus/pull/3342
[#3343]: https://github.com/Latand/delegatus/pull/3343
[#3344]: https://github.com/Latand/delegatus/pull/3344
[#3346]: https://github.com/Latand/delegatus/pull/3346
[#3347]: https://github.com/Latand/delegatus/pull/3347
[#3349]: https://github.com/Latand/delegatus/pull/3349
[#3350]: https://github.com/Latand/delegatus/pull/3350
[#3351]: https://github.com/Latand/delegatus/pull/3351
[#3352]: https://github.com/Latand/delegatus/pull/3352
[#3353]: https://github.com/Latand/delegatus/pull/3353
[#3354]: https://github.com/Latand/delegatus/pull/3354
[#3356]: https://github.com/Latand/delegatus/pull/3356
[#3357]: https://github.com/Latand/delegatus/pull/3357
[#3358]: https://github.com/Latand/delegatus/pull/3358
[#3361]: https://github.com/Latand/delegatus/pull/3361
[#3365]: https://github.com/Latand/delegatus/pull/3365
[#3370]: https://github.com/Latand/delegatus/pull/3370
[#3372]: https://github.com/Latand/delegatus/pull/3372
[#3376]: https://github.com/Latand/delegatus/pull/3376
[#3378]: https://github.com/Latand/delegatus/pull/3378
[#3379]: https://github.com/Latand/delegatus/pull/3379
[#3252]: https://github.com/Latand/delegatus/pull/3252
[#3260]: https://github.com/Latand/delegatus/pull/3260
[#3263]: https://github.com/Latand/delegatus/pull/3263
[#3265]: https://github.com/Latand/delegatus/pull/3265
[#3273]: https://github.com/Latand/delegatus/pull/3273
[#3289]: https://github.com/Latand/delegatus/pull/3289
[#3298]: https://github.com/Latand/delegatus/pull/3298
[#3308]: https://github.com/Latand/delegatus/pull/3308
[#3314]: https://github.com/Latand/delegatus/pull/3314
[#3345]: https://github.com/Latand/delegatus/pull/3345
[#3348]: https://github.com/Latand/delegatus/pull/3348
[#3371]: https://github.com/Latand/delegatus/pull/3371
[#3373]: https://github.com/Latand/delegatus/pull/3373
[#3377]: https://github.com/Latand/delegatus/pull/3377
[#3380]: https://github.com/Latand/delegatus/pull/3380
[#3381]: https://github.com/Latand/delegatus/pull/3381
[#3382]: https://github.com/Latand/delegatus/pull/3382
[#3383]: https://github.com/Latand/delegatus/pull/3383
[#3384]: https://github.com/Latand/delegatus/pull/3384
[#3386]: https://github.com/Latand/delegatus/pull/3386
[#3387]: https://github.com/Latand/delegatus/pull/3387
[#3388]: https://github.com/Latand/delegatus/pull/3388
[#3389]: https://github.com/Latand/delegatus/pull/3389
[#3390]: https://github.com/Latand/delegatus/pull/3390
[#3391]: https://github.com/Latand/delegatus/pull/3391
[#3392]: https://github.com/Latand/delegatus/pull/3392
[#3393]: https://github.com/Latand/delegatus/pull/3393
[#3394]: https://github.com/Latand/delegatus/pull/3394
[#3395]: https://github.com/Latand/delegatus/pull/3395
[#3397]: https://github.com/Latand/delegatus/pull/3397
[#3398]: https://github.com/Latand/delegatus/pull/3398
[#3399]: https://github.com/Latand/delegatus/pull/3399
[#3400]: https://github.com/Latand/delegatus/pull/3400
[#3401]: https://github.com/Latand/delegatus/pull/3401
[#3402]: https://github.com/Latand/delegatus/pull/3402
[#3403]: https://github.com/Latand/delegatus/pull/3403
[#3404]: https://github.com/Latand/delegatus/pull/3404
[#3405]: https://github.com/Latand/delegatus/pull/3405
[#3406]: https://github.com/Latand/delegatus/pull/3406
[#3407]: https://github.com/Latand/delegatus/pull/3407
[#3408]: https://github.com/Latand/delegatus/pull/3408
[#3409]: https://github.com/Latand/delegatus/pull/3409
[#3411]: https://github.com/Latand/delegatus/pull/3411
[#3412]: https://github.com/Latand/delegatus/pull/3412
[#3413]: https://github.com/Latand/delegatus/pull/3413
[#3414]: https://github.com/Latand/delegatus/pull/3414
[#3415]: https://github.com/Latand/delegatus/pull/3415
[#3416]: https://github.com/Latand/delegatus/pull/3416
[#3417]: https://github.com/Latand/delegatus/pull/3417
[#3418]: https://github.com/Latand/delegatus/pull/3418
[#3419]: https://github.com/Latand/delegatus/pull/3419
[#3421]: https://github.com/Latand/delegatus/pull/3421
[#3422]: https://github.com/Latand/delegatus/pull/3422
[#3423]: https://github.com/Latand/delegatus/pull/3423
[#3424]: https://github.com/Latand/delegatus/pull/3424
[#3425]: https://github.com/Latand/delegatus/pull/3425
[#3426]: https://github.com/Latand/delegatus/pull/3426
[#3427]: https://github.com/Latand/delegatus/pull/3427
[#3428]: https://github.com/Latand/delegatus/pull/3428
[#3429]: https://github.com/Latand/delegatus/pull/3429
[#3430]: https://github.com/Latand/delegatus/pull/3430
[#3431]: https://github.com/Latand/delegatus/pull/3431
[#3432]: https://github.com/Latand/delegatus/pull/3432
[#3433]: https://github.com/Latand/delegatus/pull/3433
[#3434]: https://github.com/Latand/delegatus/pull/3434
[#3435]: https://github.com/Latand/delegatus/pull/3435
[#3436]: https://github.com/Latand/delegatus/pull/3436
[#3437]: https://github.com/Latand/delegatus/pull/3437
[#3438]: https://github.com/Latand/delegatus/pull/3438
[#3439]: https://github.com/Latand/delegatus/pull/3439
[#3440]: https://github.com/Latand/delegatus/pull/3440
[#3441]: https://github.com/Latand/delegatus/pull/3441
[#3442]: https://github.com/Latand/delegatus/pull/3442
[#3445]: https://github.com/Latand/delegatus/pull/3445
[#3446]: https://github.com/Latand/delegatus/pull/3446
[#3447]: https://github.com/Latand/delegatus/pull/3447
[#3449]: https://github.com/Latand/delegatus/pull/3449
[#3450]: https://github.com/Latand/delegatus/pull/3450
[#3451]: https://github.com/Latand/delegatus/pull/3451
[#3452]: https://github.com/Latand/delegatus/pull/3452
[#3453]: https://github.com/Latand/delegatus/pull/3453
[#3455]: https://github.com/Latand/delegatus/pull/3455
[#3457]: https://github.com/Latand/delegatus/pull/3457
[#3459]: https://github.com/Latand/delegatus/pull/3459
[#3462]: https://github.com/Latand/delegatus/pull/3462
[#3463]: https://github.com/Latand/delegatus/pull/3463
[#3464]: https://github.com/Latand/delegatus/pull/3464
[#3465]: https://github.com/Latand/delegatus/pull/3465
[#3467]: https://github.com/Latand/delegatus/pull/3467
[#3468]: https://github.com/Latand/delegatus/pull/3468
[#3469]: https://github.com/Latand/delegatus/pull/3469
[#3470]: https://github.com/Latand/delegatus/pull/3470
[#3471]: https://github.com/Latand/delegatus/pull/3471
[#3472]: https://github.com/Latand/delegatus/pull/3472
[#3473]: https://github.com/Latand/delegatus/pull/3473
[#3474]: https://github.com/Latand/delegatus/pull/3474
[#3475]: https://github.com/Latand/delegatus/pull/3475
[#3476]: https://github.com/Latand/delegatus/pull/3476
[#3478]: https://github.com/Latand/delegatus/pull/3478
[#3480]: https://github.com/Latand/delegatus/pull/3480
[#3482]: https://github.com/Latand/delegatus/pull/3482
[#3483]: https://github.com/Latand/delegatus/pull/3483
[#3485]: https://github.com/Latand/delegatus/pull/3485
[#3486]: https://github.com/Latand/delegatus/pull/3486
[#3488]: https://github.com/Latand/delegatus/pull/3488
[#3489]: https://github.com/Latand/delegatus/pull/3489
[#3490]: https://github.com/Latand/delegatus/pull/3490
[#3492]: https://github.com/Latand/delegatus/pull/3492
[#3493]: https://github.com/Latand/delegatus/pull/3493
[#3494]: https://github.com/Latand/delegatus/pull/3494
[#3496]: https://github.com/Latand/delegatus/pull/3496
[#3498]: https://github.com/Latand/delegatus/pull/3498
[#3499]: https://github.com/Latand/delegatus/pull/3499
[#3501]: https://github.com/Latand/delegatus/pull/3501
[#3503]: https://github.com/Latand/delegatus/pull/3503
[#3504]: https://github.com/Latand/delegatus/pull/3504
[#3505]: https://github.com/Latand/delegatus/pull/3505
[#3506]: https://github.com/Latand/delegatus/pull/3506
[#3507]: https://github.com/Latand/delegatus/pull/3507
[#3508]: https://github.com/Latand/delegatus/pull/3508
[#3509]: https://github.com/Latand/delegatus/pull/3509
[#3510]: https://github.com/Latand/delegatus/pull/3510
[#3511]: https://github.com/Latand/delegatus/pull/3511
[#3513]: https://github.com/Latand/delegatus/pull/3513
[#3515]: https://github.com/Latand/delegatus/pull/3515
[#3516]: https://github.com/Latand/delegatus/pull/3516
[#3518]: https://github.com/Latand/delegatus/pull/3518
[#3519]: https://github.com/Latand/delegatus/pull/3519
[#3522]: https://github.com/Latand/delegatus/pull/3522
[#3523]: https://github.com/Latand/delegatus/pull/3523
[#3524]: https://github.com/Latand/delegatus/pull/3524
[#3525]: https://github.com/Latand/delegatus/pull/3525
[#3526]: https://github.com/Latand/delegatus/pull/3526
[#3527]: https://github.com/Latand/delegatus/pull/3527
[#3528]: https://github.com/Latand/delegatus/pull/3528
[#3529]: https://github.com/Latand/delegatus/pull/3529
[#3531]: https://github.com/Latand/delegatus/pull/3531
[#3532]: https://github.com/Latand/delegatus/pull/3532
[#3533]: https://github.com/Latand/delegatus/pull/3533
[#3534]: https://github.com/Latand/delegatus/pull/3534
[#3535]: https://github.com/Latand/delegatus/pull/3535
[#3536]: https://github.com/Latand/delegatus/pull/3536
[#3537]: https://github.com/Latand/delegatus/pull/3537
[#3538]: https://github.com/Latand/delegatus/pull/3538
[#3539]: https://github.com/Latand/delegatus/pull/3539
[#3540]: https://github.com/Latand/delegatus/pull/3540
[#3542]: https://github.com/Latand/delegatus/pull/3542
[#3543]: https://github.com/Latand/delegatus/pull/3543
[#3544]: https://github.com/Latand/delegatus/pull/3544
[#3545]: https://github.com/Latand/delegatus/pull/3545
[#3546]: https://github.com/Latand/delegatus/pull/3546
[#3547]: https://github.com/Latand/delegatus/pull/3547
[#3548]: https://github.com/Latand/delegatus/pull/3548
[#3549]: https://github.com/Latand/delegatus/pull/3549
[#3550]: https://github.com/Latand/delegatus/pull/3550
[#3551]: https://github.com/Latand/delegatus/pull/3551
[#3552]: https://github.com/Latand/delegatus/pull/3552
[#3553]: https://github.com/Latand/delegatus/pull/3553
[#3554]: https://github.com/Latand/delegatus/pull/3554
[#3555]: https://github.com/Latand/delegatus/pull/3555
[#3557]: https://github.com/Latand/delegatus/pull/3557
[#3558]: https://github.com/Latand/delegatus/pull/3558
[#3559]: https://github.com/Latand/delegatus/pull/3559
[#3560]: https://github.com/Latand/delegatus/pull/3560
[#3561]: https://github.com/Latand/delegatus/pull/3561
[#3562]: https://github.com/Latand/delegatus/pull/3562
[#3564]: https://github.com/Latand/delegatus/pull/3564
[#3565]: https://github.com/Latand/delegatus/pull/3565
[#3566]: https://github.com/Latand/delegatus/pull/3566
[#3568]: https://github.com/Latand/delegatus/pull/3568
[#3569]: https://github.com/Latand/delegatus/pull/3569
[#3570]: https://github.com/Latand/delegatus/pull/3570
[#3571]: https://github.com/Latand/delegatus/pull/3571
[#3572]: https://github.com/Latand/delegatus/pull/3572
[#3573]: https://github.com/Latand/delegatus/pull/3573
[#3575]: https://github.com/Latand/delegatus/pull/3575
[#3577]: https://github.com/Latand/delegatus/pull/3577
[#3578]: https://github.com/Latand/delegatus/pull/3578
[#3579]: https://github.com/Latand/delegatus/pull/3579
[#3580]: https://github.com/Latand/delegatus/pull/3580
[#3581]: https://github.com/Latand/delegatus/pull/3581
[#3582]: https://github.com/Latand/delegatus/pull/3582
[#3584]: https://github.com/Latand/delegatus/pull/3584
[#3586]: https://github.com/Latand/delegatus/pull/3586
[#3588]: https://github.com/Latand/delegatus/pull/3588
[#3595]: https://github.com/Latand/delegatus/pull/3595
[#3597]: https://github.com/Latand/delegatus/pull/3597
[#3598]: https://github.com/Latand/delegatus/pull/3598
[#3602]: https://github.com/Latand/delegatus/pull/3602
[#3603]: https://github.com/Latand/delegatus/pull/3603
[#3604]: https://github.com/Latand/delegatus/pull/3604
[#3605]: https://github.com/Latand/delegatus/pull/3605
[#3607]: https://github.com/Latand/delegatus/pull/3607
[#3608]: https://github.com/Latand/delegatus/pull/3608
[#3609]: https://github.com/Latand/delegatus/pull/3609
[#3610]: https://github.com/Latand/delegatus/pull/3610
[#3611]: https://github.com/Latand/delegatus/pull/3611
[#3612]: https://github.com/Latand/delegatus/pull/3612
[#3613]: https://github.com/Latand/delegatus/pull/3613
[#3616]: https://github.com/Latand/delegatus/pull/3616
[#3617]: https://github.com/Latand/delegatus/pull/3617
[#3618]: https://github.com/Latand/delegatus/pull/3618
[#3627]: https://github.com/Latand/delegatus/pull/3627
[#3628]: https://github.com/Latand/delegatus/pull/3628
[#3629]: https://github.com/Latand/delegatus/pull/3629
[#3630]: https://github.com/Latand/delegatus/pull/3630
[#3631]: https://github.com/Latand/delegatus/pull/3631
[#3632]: https://github.com/Latand/delegatus/pull/3632
[#3633]: https://github.com/Latand/delegatus/pull/3633
[#3634]: https://github.com/Latand/delegatus/pull/3634
[#3635]: https://github.com/Latand/delegatus/pull/3635
[#3636]: https://github.com/Latand/delegatus/pull/3636
[#3637]: https://github.com/Latand/delegatus/pull/3637
[#3638]: https://github.com/Latand/delegatus/pull/3638
[#3642]: https://github.com/Latand/delegatus/pull/3642
[#3645]: https://github.com/Latand/delegatus/pull/3645
[#3646]: https://github.com/Latand/delegatus/pull/3646
[#3648]: https://github.com/Latand/delegatus/pull/3648
[#3649]: https://github.com/Latand/delegatus/pull/3649
[#3651]: https://github.com/Latand/delegatus/pull/3651
[#3653]: https://github.com/Latand/delegatus/pull/3653
[#3654]: https://github.com/Latand/delegatus/pull/3654
[#3655]: https://github.com/Latand/delegatus/pull/3655
[#3656]: https://github.com/Latand/delegatus/pull/3656
[#3657]: https://github.com/Latand/delegatus/pull/3657
[#3658]: https://github.com/Latand/delegatus/pull/3658
[#3659]: https://github.com/Latand/delegatus/pull/3659
[#3661]: https://github.com/Latand/delegatus/pull/3661
[#3663]: https://github.com/Latand/delegatus/pull/3663
[#3665]: https://github.com/Latand/delegatus/pull/3665
[#3666]: https://github.com/Latand/delegatus/pull/3666
[#3667]: https://github.com/Latand/delegatus/pull/3667
[#3669]: https://github.com/Latand/delegatus/pull/3669
[#3670]: https://github.com/Latand/delegatus/pull/3670
[#3671]: https://github.com/Latand/delegatus/pull/3671
[#3672]: https://github.com/Latand/delegatus/pull/3672
[#3673]: https://github.com/Latand/delegatus/pull/3673
[#3674]: https://github.com/Latand/delegatus/pull/3674
[#3676]: https://github.com/Latand/delegatus/pull/3676
[#3678]: https://github.com/Latand/delegatus/pull/3678
[#3679]: https://github.com/Latand/delegatus/pull/3679
[#3680]: https://github.com/Latand/delegatus/pull/3680
[#3681]: https://github.com/Latand/delegatus/pull/3681
[#3682]: https://github.com/Latand/delegatus/pull/3682
[#3683]: https://github.com/Latand/delegatus/pull/3683
[#3686]: https://github.com/Latand/delegatus/pull/3686
[#3691]: https://github.com/Latand/delegatus/pull/3691
[#3693]: https://github.com/Latand/delegatus/pull/3693
[#3694]: https://github.com/Latand/delegatus/pull/3694
[#3697]: https://github.com/Latand/delegatus/pull/3697
[#3701]: https://github.com/Latand/delegatus/pull/3701
[#3703]: https://github.com/Latand/delegatus/pull/3703
[#3705]: https://github.com/Latand/delegatus/pull/3705
[#3708]: https://github.com/Latand/delegatus/pull/3708
[#3709]: https://github.com/Latand/delegatus/pull/3709
[#3712]: https://github.com/Latand/delegatus/pull/3712
[#3714]: https://github.com/Latand/delegatus/pull/3714
[#3716]: https://github.com/Latand/delegatus/pull/3716
[#3718]: https://github.com/Latand/delegatus/pull/3718
[#3721]: https://github.com/Latand/delegatus/pull/3721
[#3722]: https://github.com/Latand/delegatus/pull/3722
[#3723]: https://github.com/Latand/delegatus/pull/3723
[#3725]: https://github.com/Latand/delegatus/pull/3725
[#3726]: https://github.com/Latand/delegatus/pull/3726
[#3727]: https://github.com/Latand/delegatus/pull/3727
[#3728]: https://github.com/Latand/delegatus/pull/3728
[#3732]: https://github.com/Latand/delegatus/pull/3732
[#3733]: https://github.com/Latand/delegatus/pull/3733
[#3734]: https://github.com/Latand/delegatus/pull/3734
[#3735]: https://github.com/Latand/delegatus/pull/3735
[#3736]: https://github.com/Latand/delegatus/pull/3736
[#3739]: https://github.com/Latand/delegatus/pull/3739
[#3742]: https://github.com/Latand/delegatus/pull/3742
[#3743]: https://github.com/Latand/delegatus/pull/3743
[#3744]: https://github.com/Latand/delegatus/pull/3744
[#3745]: https://github.com/Latand/delegatus/pull/3745
[#3748]: https://github.com/Latand/delegatus/pull/3748
[#3750]: https://github.com/Latand/delegatus/pull/3750
[#3758]: https://github.com/Latand/delegatus/pull/3758
[#3759]: https://github.com/Latand/delegatus/pull/3759
[#3766]: https://github.com/Latand/delegatus/pull/3766
[#3769]: https://github.com/Latand/delegatus/pull/3769
[#3770]: https://github.com/Latand/delegatus/pull/3770
[#3771]: https://github.com/Latand/delegatus/pull/3771
[#3772]: https://github.com/Latand/delegatus/pull/3772
[#3773]: https://github.com/Latand/delegatus/pull/3773
[#3774]: https://github.com/Latand/delegatus/pull/3774
[#3775]: https://github.com/Latand/delegatus/pull/3775
[#3777]: https://github.com/Latand/delegatus/pull/3777
[#3778]: https://github.com/Latand/delegatus/pull/3778
[#3780]: https://github.com/Latand/delegatus/pull/3780
[#3785]: https://github.com/Latand/delegatus/pull/3785
[#3787]: https://github.com/Latand/delegatus/pull/3787
[#3789]: https://github.com/Latand/delegatus/pull/3789
[#3790]: https://github.com/Latand/delegatus/pull/3790
[#3792]: https://github.com/Latand/delegatus/pull/3792
[#3793]: https://github.com/Latand/delegatus/pull/3793
[#3794]: https://github.com/Latand/delegatus/pull/3794
[#3796]: https://github.com/Latand/delegatus/pull/3796
[#3798]: https://github.com/Latand/delegatus/pull/3798
[#3799]: https://github.com/Latand/delegatus/pull/3799
[#3800]: https://github.com/Latand/delegatus/pull/3800
[#3804]: https://github.com/Latand/delegatus/pull/3804
[#3806]: https://github.com/Latand/delegatus/pull/3806
[#3808]: https://github.com/Latand/delegatus/pull/3808
[#3810]: https://github.com/Latand/delegatus/pull/3810
[#3812]: https://github.com/Latand/delegatus/pull/3812
[#3813]: https://github.com/Latand/delegatus/pull/3813
[#3814]: https://github.com/Latand/delegatus/pull/3814
[#3815]: https://github.com/Latand/delegatus/pull/3815
[#3816]: https://github.com/Latand/delegatus/pull/3816
[#3817]: https://github.com/Latand/delegatus/pull/3817
[#3819]: https://github.com/Latand/delegatus/pull/3819
[#3821]: https://github.com/Latand/delegatus/pull/3821
[#3822]: https://github.com/Latand/delegatus/pull/3822
[#3823]: https://github.com/Latand/delegatus/pull/3823
[#3828]: https://github.com/Latand/delegatus/pull/3828
[#3832]: https://github.com/Latand/delegatus/pull/3832
[#3834]: https://github.com/Latand/delegatus/pull/3834
[#3835]: https://github.com/Latand/delegatus/pull/3835
[#3836]: https://github.com/Latand/delegatus/pull/3836
[#3837]: https://github.com/Latand/delegatus/pull/3837
[#3838]: https://github.com/Latand/delegatus/pull/3838
[#3839]: https://github.com/Latand/delegatus/pull/3839
[#3840]: https://github.com/Latand/delegatus/pull/3840
[#3841]: https://github.com/Latand/delegatus/pull/3841
[#3842]: https://github.com/Latand/delegatus/pull/3842
[#3843]: https://github.com/Latand/delegatus/pull/3843
[#3844]: https://github.com/Latand/delegatus/pull/3844
[#3845]: https://github.com/Latand/delegatus/pull/3845
[#3846]: https://github.com/Latand/delegatus/pull/3846
[#3847]: https://github.com/Latand/delegatus/pull/3847
[#3848]: https://github.com/Latand/delegatus/pull/3848
[#3849]: https://github.com/Latand/delegatus/pull/3849
[#3850]: https://github.com/Latand/delegatus/pull/3850
[#3851]: https://github.com/Latand/delegatus/pull/3851
[#3852]: https://github.com/Latand/delegatus/pull/3852
[#3853]: https://github.com/Latand/delegatus/pull/3853
[#3855]: https://github.com/Latand/delegatus/pull/3855
[#3856]: https://github.com/Latand/delegatus/pull/3856
[#3857]: https://github.com/Latand/delegatus/pull/3857
[#3858]: https://github.com/Latand/delegatus/pull/3858
[#3859]: https://github.com/Latand/delegatus/pull/3859
[#3860]: https://github.com/Latand/delegatus/pull/3860
[#3863]: https://github.com/Latand/delegatus/pull/3863
[#3864]: https://github.com/Latand/delegatus/pull/3864
[#3865]: https://github.com/Latand/delegatus/pull/3865
[#3866]: https://github.com/Latand/delegatus/pull/3866
[#3867]: https://github.com/Latand/delegatus/pull/3867
[#3868]: https://github.com/Latand/delegatus/pull/3868
[#3870]: https://github.com/Latand/delegatus/pull/3870
[#3871]: https://github.com/Latand/delegatus/pull/3871
[#3872]: https://github.com/Latand/delegatus/pull/3872
[#3873]: https://github.com/Latand/delegatus/pull/3873
[#3876]: https://github.com/Latand/delegatus/pull/3876
[#3877]: https://github.com/Latand/delegatus/pull/3877
[#3878]: https://github.com/Latand/delegatus/pull/3878
[#3879]: https://github.com/Latand/delegatus/pull/3879
[#3880]: https://github.com/Latand/delegatus/pull/3880
[#3881]: https://github.com/Latand/delegatus/pull/3881
[#3882]: https://github.com/Latand/delegatus/pull/3882
[#3883]: https://github.com/Latand/delegatus/pull/3883
[#3884]: https://github.com/Latand/delegatus/pull/3884
[#3885]: https://github.com/Latand/delegatus/pull/3885
[#3886]: https://github.com/Latand/delegatus/pull/3886
[#3887]: https://github.com/Latand/delegatus/pull/3887
[#3888]: https://github.com/Latand/delegatus/pull/3888
[#3889]: https://github.com/Latand/delegatus/pull/3889
[#3892]: https://github.com/Latand/delegatus/pull/3892
[#3893]: https://github.com/Latand/delegatus/pull/3893
[#3894]: https://github.com/Latand/delegatus/pull/3894
[#3895]: https://github.com/Latand/delegatus/pull/3895
[#3896]: https://github.com/Latand/delegatus/pull/3896
[#3897]: https://github.com/Latand/delegatus/pull/3897
[#3898]: https://github.com/Latand/delegatus/pull/3898
[#3899]: https://github.com/Latand/delegatus/pull/3899
[#3906]: https://github.com/Latand/delegatus/pull/3906
[#3907]: https://github.com/Latand/delegatus/pull/3907
[#3908]: https://github.com/Latand/delegatus/pull/3908
[#3909]: https://github.com/Latand/delegatus/pull/3909
[#3910]: https://github.com/Latand/delegatus/pull/3910
[#3911]: https://github.com/Latand/delegatus/pull/3911
[#3913]: https://github.com/Latand/delegatus/pull/3913
[#3914]: https://github.com/Latand/delegatus/pull/3914
[#3915]: https://github.com/Latand/delegatus/pull/3915
[#3917]: https://github.com/Latand/delegatus/pull/3917
[#3918]: https://github.com/Latand/delegatus/pull/3918
[#3919]: https://github.com/Latand/delegatus/pull/3919
[#3920]: https://github.com/Latand/delegatus/pull/3920
[#3922]: https://github.com/Latand/delegatus/pull/3922
[#3923]: https://github.com/Latand/delegatus/pull/3923
[#3924]: https://github.com/Latand/delegatus/pull/3924
[#3925]: https://github.com/Latand/delegatus/pull/3925
[#3926]: https://github.com/Latand/delegatus/pull/3926
[#3927]: https://github.com/Latand/delegatus/pull/3927
[#3928]: https://github.com/Latand/delegatus/pull/3928
[#3929]: https://github.com/Latand/delegatus/pull/3929
[#3930]: https://github.com/Latand/delegatus/pull/3930
[#3931]: https://github.com/Latand/delegatus/pull/3931
[#3933]: https://github.com/Latand/delegatus/pull/3933
[#3935]: https://github.com/Latand/delegatus/pull/3935
[#3936]: https://github.com/Latand/delegatus/pull/3936
[#3937]: https://github.com/Latand/delegatus/pull/3937
[#3938]: https://github.com/Latand/delegatus/pull/3938
[#3939]: https://github.com/Latand/delegatus/pull/3939
[#3940]: https://github.com/Latand/delegatus/pull/3940
[#3941]: https://github.com/Latand/delegatus/pull/3941
[#3942]: https://github.com/Latand/delegatus/pull/3942
[#3943]: https://github.com/Latand/delegatus/pull/3943
[#3944]: https://github.com/Latand/delegatus/pull/3944
[#3945]: https://github.com/Latand/delegatus/pull/3945
[#3946]: https://github.com/Latand/delegatus/pull/3946
[#3947]: https://github.com/Latand/delegatus/pull/3947
[#3948]: https://github.com/Latand/delegatus/pull/3948
[#3951]: https://github.com/Latand/delegatus/pull/3951
[#3952]: https://github.com/Latand/delegatus/pull/3952
[#3953]: https://github.com/Latand/delegatus/pull/3953
[#3954]: https://github.com/Latand/delegatus/pull/3954
[#3955]: https://github.com/Latand/delegatus/pull/3955
[#3956]: https://github.com/Latand/delegatus/pull/3956
[#3957]: https://github.com/Latand/delegatus/pull/3957
[#3958]: https://github.com/Latand/delegatus/pull/3958
[#3959]: https://github.com/Latand/delegatus/pull/3959
[#3960]: https://github.com/Latand/delegatus/pull/3960
[#3961]: https://github.com/Latand/delegatus/pull/3961
[#3963]: https://github.com/Latand/delegatus/pull/3963
[#3964]: https://github.com/Latand/delegatus/pull/3964
[#3966]: https://github.com/Latand/delegatus/pull/3966
[#3967]: https://github.com/Latand/delegatus/pull/3967
[#3970]: https://github.com/Latand/delegatus/pull/3970
[#3971]: https://github.com/Latand/delegatus/pull/3971
[#3972]: https://github.com/Latand/delegatus/pull/3972
[#3973]: https://github.com/Latand/delegatus/pull/3973
[#3975]: https://github.com/Latand/delegatus/pull/3975
[#3977]: https://github.com/Latand/delegatus/pull/3977
[#3979]: https://github.com/Latand/delegatus/pull/3979
[#3980]: https://github.com/Latand/delegatus/pull/3980
[#3981]: https://github.com/Latand/delegatus/pull/3981
[#3982]: https://github.com/Latand/delegatus/pull/3982
[#3983]: https://github.com/Latand/delegatus/pull/3983
[#3984]: https://github.com/Latand/delegatus/pull/3984
[#3985]: https://github.com/Latand/delegatus/pull/3985
[#3986]: https://github.com/Latand/delegatus/pull/3986
[#3988]: https://github.com/Latand/delegatus/pull/3988
[#3989]: https://github.com/Latand/delegatus/pull/3989
[#3990]: https://github.com/Latand/delegatus/pull/3990
[#3991]: https://github.com/Latand/delegatus/pull/3991
[#3992]: https://github.com/Latand/delegatus/pull/3992
[#3993]: https://github.com/Latand/delegatus/pull/3993
[#3994]: https://github.com/Latand/delegatus/pull/3994
[#3997]: https://github.com/Latand/delegatus/pull/3997
[#3998]: https://github.com/Latand/delegatus/pull/3998
[#3999]: https://github.com/Latand/delegatus/pull/3999
[#4000]: https://github.com/Latand/delegatus/pull/4000
[#4001]: https://github.com/Latand/delegatus/pull/4001
[#4002]: https://github.com/Latand/delegatus/pull/4002
[#4003]: https://github.com/Latand/delegatus/pull/4003
[#4004]: https://github.com/Latand/delegatus/pull/4004
[#4005]: https://github.com/Latand/delegatus/pull/4005
[#4006]: https://github.com/Latand/delegatus/pull/4006
[#4007]: https://github.com/Latand/delegatus/pull/4007
[#4008]: https://github.com/Latand/delegatus/pull/4008
[#4009]: https://github.com/Latand/delegatus/pull/4009
[#4010]: https://github.com/Latand/delegatus/pull/4010
[#4012]: https://github.com/Latand/delegatus/pull/4012
[#4014]: https://github.com/Latand/delegatus/pull/4014
[#4015]: https://github.com/Latand/delegatus/pull/4015
[#4017]: https://github.com/Latand/delegatus/pull/4017
[#4019]: https://github.com/Latand/delegatus/pull/4019
[#4020]: https://github.com/Latand/delegatus/pull/4020
[#4021]: https://github.com/Latand/delegatus/pull/4021
[#3706]: https://github.com/Latand/delegatus/pull/3706
[#3949]: https://github.com/Latand/delegatus/pull/3949
[#3950]: https://github.com/Latand/delegatus/pull/3950
[#3987]: https://github.com/Latand/delegatus/pull/3987
[#3995]: https://github.com/Latand/delegatus/pull/3995
[#4013]: https://github.com/Latand/delegatus/pull/4013
[#4016]: https://github.com/Latand/delegatus/pull/4016
[#4023]: https://github.com/Latand/delegatus/pull/4023
[#4024]: https://github.com/Latand/delegatus/pull/4024
[#4026]: https://github.com/Latand/delegatus/pull/4026
[#4029]: https://github.com/Latand/delegatus/pull/4029
[#4030]: https://github.com/Latand/delegatus/pull/4030
[#4033]: https://github.com/Latand/delegatus/pull/4033
[#4034]: https://github.com/Latand/delegatus/pull/4034
[#4035]: https://github.com/Latand/delegatus/pull/4035
[#4037]: https://github.com/Latand/delegatus/pull/4037
[#4038]: https://github.com/Latand/delegatus/pull/4038
[#4040]: https://github.com/Latand/delegatus/pull/4040
[#4041]: https://github.com/Latand/delegatus/pull/4041
[#4042]: https://github.com/Latand/delegatus/pull/4042
[#4043]: https://github.com/Latand/delegatus/pull/4043
[#4044]: https://github.com/Latand/delegatus/pull/4044
[#4045]: https://github.com/Latand/delegatus/pull/4045
[#4048]: https://github.com/Latand/delegatus/pull/4048
[#4055]: https://github.com/Latand/delegatus/pull/4055
[#4056]: https://github.com/Latand/delegatus/pull/4056
[#4057]: https://github.com/Latand/delegatus/pull/4057
[#4058]: https://github.com/Latand/delegatus/pull/4058
[#4059]: https://github.com/Latand/delegatus/pull/4059
[#4060]: https://github.com/Latand/delegatus/pull/4060
[#4070]: https://github.com/Latand/delegatus/pull/4070
[#4071]: https://github.com/Latand/delegatus/pull/4071
[#4076]: https://github.com/Latand/delegatus/pull/4076
[#4077]: https://github.com/Latand/delegatus/pull/4077
[#4078]: https://github.com/Latand/delegatus/pull/4078
[#4082]: https://github.com/Latand/delegatus/pull/4082
[#4083]: https://github.com/Latand/delegatus/pull/4083
[#4084]: https://github.com/Latand/delegatus/pull/4084
[#4085]: https://github.com/Latand/delegatus/pull/4085
[#4086]: https://github.com/Latand/delegatus/pull/4086
[#4087]: https://github.com/Latand/delegatus/pull/4087
[#4089]: https://github.com/Latand/delegatus/pull/4089
[#4090]: https://github.com/Latand/delegatus/pull/4090
[#4091]: https://github.com/Latand/delegatus/pull/4091
[#4094]: https://github.com/Latand/delegatus/pull/4094
[#4098]: https://github.com/Latand/delegatus/pull/4098
[#4099]: https://github.com/Latand/delegatus/pull/4099
[#4102]: https://github.com/Latand/delegatus/pull/4102
[#4105]: https://github.com/Latand/delegatus/pull/4105
[#4107]: https://github.com/Latand/delegatus/pull/4107
[#4108]: https://github.com/Latand/delegatus/pull/4108
[#4109]: https://github.com/Latand/delegatus/pull/4109
[#4117]: https://github.com/Latand/delegatus/pull/4117
[#3978]: https://github.com/Latand/delegatus/pull/3978
[#4027]: https://github.com/Latand/delegatus/pull/4027
[#4032]: https://github.com/Latand/delegatus/pull/4032
[#4039]: https://github.com/Latand/delegatus/pull/4039
[#4049]: https://github.com/Latand/delegatus/pull/4049
[#4051]: https://github.com/Latand/delegatus/pull/4051
[#4061]: https://github.com/Latand/delegatus/pull/4061
[#4062]: https://github.com/Latand/delegatus/pull/4062
[#4064]: https://github.com/Latand/delegatus/pull/4064
[#4065]: https://github.com/Latand/delegatus/pull/4065
[#4067]: https://github.com/Latand/delegatus/pull/4067
[#4069]: https://github.com/Latand/delegatus/pull/4069
[#4075]: https://github.com/Latand/delegatus/pull/4075
[#4093]: https://github.com/Latand/delegatus/pull/4093
[#4095]: https://github.com/Latand/delegatus/pull/4095
[#4096]: https://github.com/Latand/delegatus/pull/4096
[#4097]: https://github.com/Latand/delegatus/pull/4097
[#4100]: https://github.com/Latand/delegatus/pull/4100
[#4103]: https://github.com/Latand/delegatus/pull/4103
[#4104]: https://github.com/Latand/delegatus/pull/4104
[#4110]: https://github.com/Latand/delegatus/pull/4110
[#4116]: https://github.com/Latand/delegatus/pull/4116
[#4118]: https://github.com/Latand/delegatus/pull/4118
[#4119]: https://github.com/Latand/delegatus/pull/4119
[#4120]: https://github.com/Latand/delegatus/pull/4120
[#4122]: https://github.com/Latand/delegatus/pull/4122
[#4123]: https://github.com/Latand/delegatus/pull/4123
[#4124]: https://github.com/Latand/delegatus/pull/4124
[#4127]: https://github.com/Latand/delegatus/pull/4127
[#4129]: https://github.com/Latand/delegatus/pull/4129
[#4130]: https://github.com/Latand/delegatus/pull/4130
[#4132]: https://github.com/Latand/delegatus/pull/4132
[#4133]: https://github.com/Latand/delegatus/pull/4133
[#4139]: https://github.com/Latand/delegatus/pull/4139
[#4145]: https://github.com/Latand/delegatus/pull/4145
[#4146]: https://github.com/Latand/delegatus/pull/4146
[#4147]: https://github.com/Latand/delegatus/pull/4147
[#4148]: https://github.com/Latand/delegatus/pull/4148
[#4149]: https://github.com/Latand/delegatus/pull/4149
[#4150]: https://github.com/Latand/delegatus/pull/4150
[#4157]: https://github.com/Latand/delegatus/pull/4157
[#4161]: https://github.com/Latand/delegatus/pull/4161
[#4162]: https://github.com/Latand/delegatus/pull/4162
[#4164]: https://github.com/Latand/delegatus/pull/4164
[#4165]: https://github.com/Latand/delegatus/pull/4165
[#4168]: https://github.com/Latand/delegatus/pull/4168
[#4169]: https://github.com/Latand/delegatus/pull/4169
[#4170]: https://github.com/Latand/delegatus/pull/4170
[#4177]: https://github.com/Latand/delegatus/pull/4177
[#4181]: https://github.com/Latand/delegatus/pull/4181
[#4185]: https://github.com/Latand/delegatus/pull/4185
[#4188]: https://github.com/Latand/delegatus/pull/4188
[#4189]: https://github.com/Latand/delegatus/pull/4189
[#3795]: https://github.com/Latand/delegatus/pull/3795
[#3934]: https://github.com/Latand/delegatus/pull/3934
[#4022]: https://github.com/Latand/delegatus/pull/4022
[#4144]: https://github.com/Latand/delegatus/pull/4144
[#4156]: https://github.com/Latand/delegatus/pull/4156
[#4158]: https://github.com/Latand/delegatus/pull/4158
[#4174]: https://github.com/Latand/delegatus/pull/4174
[#4180]: https://github.com/Latand/delegatus/pull/4180
[#4182]: https://github.com/Latand/delegatus/pull/4182
[#4183]: https://github.com/Latand/delegatus/pull/4183
[#4193]: https://github.com/Latand/delegatus/pull/4193
[#4196]: https://github.com/Latand/delegatus/pull/4196
[#4198]: https://github.com/Latand/delegatus/pull/4198
[#4199]: https://github.com/Latand/delegatus/pull/4199
[#4200]: https://github.com/Latand/delegatus/pull/4200
[#4201]: https://github.com/Latand/delegatus/pull/4201
[#4210]: https://github.com/Latand/delegatus/pull/4210
[#4211]: https://github.com/Latand/delegatus/pull/4211
[#4214]: https://github.com/Latand/delegatus/pull/4214
[#4216]: https://github.com/Latand/delegatus/pull/4216
[#4217]: https://github.com/Latand/delegatus/pull/4217
[#4218]: https://github.com/Latand/delegatus/pull/4218
[#4219]: https://github.com/Latand/delegatus/pull/4219
[#4221]: https://github.com/Latand/delegatus/pull/4221
[#4223]: https://github.com/Latand/delegatus/pull/4223
[#4226]: https://github.com/Latand/delegatus/pull/4226
[#4227]: https://github.com/Latand/delegatus/pull/4227
[#4233]: https://github.com/Latand/delegatus/pull/4233
[#4234]: https://github.com/Latand/delegatus/pull/4234
[#4235]: https://github.com/Latand/delegatus/pull/4235
[#4236]: https://github.com/Latand/delegatus/pull/4236
[#4237]: https://github.com/Latand/delegatus/pull/4237
[#4238]: https://github.com/Latand/delegatus/pull/4238
[#4240]: https://github.com/Latand/delegatus/pull/4240
[#4243]: https://github.com/Latand/delegatus/pull/4243
[#4245]: https://github.com/Latand/delegatus/pull/4245
[#4247]: https://github.com/Latand/delegatus/pull/4247
[#4248]: https://github.com/Latand/delegatus/pull/4248
[#4249]: https://github.com/Latand/delegatus/pull/4249
[#4250]: https://github.com/Latand/delegatus/pull/4250
[#4251]: https://github.com/Latand/delegatus/pull/4251
[#4252]: https://github.com/Latand/delegatus/pull/4252
[#4254]: https://github.com/Latand/delegatus/pull/4254
[#4255]: https://github.com/Latand/delegatus/pull/4255
[#4256]: https://github.com/Latand/delegatus/pull/4256
[#4257]: https://github.com/Latand/delegatus/pull/4257
[#4259]: https://github.com/Latand/delegatus/pull/4259
[#4260]: https://github.com/Latand/delegatus/pull/4260
[#4262]: https://github.com/Latand/delegatus/pull/4262
[#4265]: https://github.com/Latand/delegatus/pull/4265
[#4269]: https://github.com/Latand/delegatus/pull/4269
[#4272]: https://github.com/Latand/delegatus/pull/4272
[#4276]: https://github.com/Latand/delegatus/pull/4276
[#4277]: https://github.com/Latand/delegatus/pull/4277
[#4294]: https://github.com/Latand/delegatus/pull/4294
[#4297]: https://github.com/Latand/delegatus/pull/4297
[#4298]: https://github.com/Latand/delegatus/pull/4298
[#4299]: https://github.com/Latand/delegatus/pull/4299
[#4301]: https://github.com/Latand/delegatus/pull/4301
[#4302]: https://github.com/Latand/delegatus/pull/4302
[#4304]: https://github.com/Latand/delegatus/pull/4304
[#4305]: https://github.com/Latand/delegatus/pull/4305
[#4308]: https://github.com/Latand/delegatus/pull/4308
[#4309]: https://github.com/Latand/delegatus/pull/4309
[#4318]: https://github.com/Latand/delegatus/pull/4318
[#4322]: https://github.com/Latand/delegatus/pull/4322
[#4324]: https://github.com/Latand/delegatus/pull/4324
[#4325]: https://github.com/Latand/delegatus/pull/4325
[#4326]: https://github.com/Latand/delegatus/pull/4326
[#4328]: https://github.com/Latand/delegatus/pull/4328
[#4332]: https://github.com/Latand/delegatus/pull/4332
[#4333]: https://github.com/Latand/delegatus/pull/4333
[#4334]: https://github.com/Latand/delegatus/pull/4334
[#4341]: https://github.com/Latand/delegatus/pull/4341
[#4342]: https://github.com/Latand/delegatus/pull/4342
[#4343]: https://github.com/Latand/delegatus/pull/4343
[#4344]: https://github.com/Latand/delegatus/pull/4344
[#4346]: https://github.com/Latand/delegatus/pull/4346
[#4347]: https://github.com/Latand/delegatus/pull/4347
[#4350]: https://github.com/Latand/delegatus/pull/4350
[#4351]: https://github.com/Latand/delegatus/pull/4351
[#3585]: https://github.com/Latand/delegatus/pull/3585
[#4079]: https://github.com/Latand/delegatus/pull/4079
[#4171]: https://github.com/Latand/delegatus/pull/4171
[#4178]: https://github.com/Latand/delegatus/pull/4178
[#4179]: https://github.com/Latand/delegatus/pull/4179
[#4222]: https://github.com/Latand/delegatus/pull/4222
[#4229]: https://github.com/Latand/delegatus/pull/4229
[#4258]: https://github.com/Latand/delegatus/pull/4258
[#4264]: https://github.com/Latand/delegatus/pull/4264
[#4270]: https://github.com/Latand/delegatus/pull/4270
[#4291]: https://github.com/Latand/delegatus/pull/4291
[#4293]: https://github.com/Latand/delegatus/pull/4293
[#4311]: https://github.com/Latand/delegatus/pull/4311
[#4312]: https://github.com/Latand/delegatus/pull/4312
[#4315]: https://github.com/Latand/delegatus/pull/4315
[#4316]: https://github.com/Latand/delegatus/pull/4316
[#4323]: https://github.com/Latand/delegatus/pull/4323
[#4337]: https://github.com/Latand/delegatus/pull/4337
[#4345]: https://github.com/Latand/delegatus/pull/4345
[#4348]: https://github.com/Latand/delegatus/pull/4348
[#4352]: https://github.com/Latand/delegatus/pull/4352
[#4356]: https://github.com/Latand/delegatus/pull/4356
[#4359]: https://github.com/Latand/delegatus/pull/4359
[#4363]: https://github.com/Latand/delegatus/pull/4363
[#4364]: https://github.com/Latand/delegatus/pull/4364
[#4365]: https://github.com/Latand/delegatus/pull/4365
[#4366]: https://github.com/Latand/delegatus/pull/4366
[#4372]: https://github.com/Latand/delegatus/pull/4372
[#4374]: https://github.com/Latand/delegatus/pull/4374
[#4375]: https://github.com/Latand/delegatus/pull/4375
[#4376]: https://github.com/Latand/delegatus/pull/4376
[#4377]: https://github.com/Latand/delegatus/pull/4377
[#4378]: https://github.com/Latand/delegatus/pull/4378
[#4380]: https://github.com/Latand/delegatus/pull/4380
[#4381]: https://github.com/Latand/delegatus/pull/4381
[#4383]: https://github.com/Latand/delegatus/pull/4383
[#4384]: https://github.com/Latand/delegatus/pull/4384
[#4386]: https://github.com/Latand/delegatus/pull/4386
[#4388]: https://github.com/Latand/delegatus/pull/4388
[#4391]: https://github.com/Latand/delegatus/pull/4391
[#4395]: https://github.com/Latand/delegatus/pull/4395
[#4396]: https://github.com/Latand/delegatus/pull/4396
[#4397]: https://github.com/Latand/delegatus/pull/4397
[#4399]: https://github.com/Latand/delegatus/pull/4399
[#4400]: https://github.com/Latand/delegatus/pull/4400
[#4401]: https://github.com/Latand/delegatus/pull/4401
[#4402]: https://github.com/Latand/delegatus/pull/4402
[#4403]: https://github.com/Latand/delegatus/pull/4403
[#4404]: https://github.com/Latand/delegatus/pull/4404
[#4407]: https://github.com/Latand/delegatus/pull/4407
[#4412]: https://github.com/Latand/delegatus/pull/4412
[#4415]: https://github.com/Latand/delegatus/pull/4415
[#4416]: https://github.com/Latand/delegatus/pull/4416
[#4418]: https://github.com/Latand/delegatus/pull/4418
[#4419]: https://github.com/Latand/delegatus/pull/4419
[#4420]: https://github.com/Latand/delegatus/pull/4420
[#4422]: https://github.com/Latand/delegatus/pull/4422
[#4423]: https://github.com/Latand/delegatus/pull/4423
[#4426]: https://github.com/Latand/delegatus/pull/4426
[#4427]: https://github.com/Latand/delegatus/pull/4427
[#4428]: https://github.com/Latand/delegatus/pull/4428
[#4429]: https://github.com/Latand/delegatus/pull/4429
[#4430]: https://github.com/Latand/delegatus/pull/4430
[#4431]: https://github.com/Latand/delegatus/pull/4431
[#4432]: https://github.com/Latand/delegatus/pull/4432
[#4433]: https://github.com/Latand/delegatus/pull/4433
[#4434]: https://github.com/Latand/delegatus/pull/4434
[#4436]: https://github.com/Latand/delegatus/pull/4436
[#4437]: https://github.com/Latand/delegatus/pull/4437
[#4438]: https://github.com/Latand/delegatus/pull/4438
[#4439]: https://github.com/Latand/delegatus/pull/4439
[#4440]: https://github.com/Latand/delegatus/pull/4440
[#4441]: https://github.com/Latand/delegatus/pull/4441
[#4442]: https://github.com/Latand/delegatus/pull/4442
[#4443]: https://github.com/Latand/delegatus/pull/4443
[#4445]: https://github.com/Latand/delegatus/pull/4445
[#4446]: https://github.com/Latand/delegatus/pull/4446
[#4447]: https://github.com/Latand/delegatus/pull/4447
[#4448]: https://github.com/Latand/delegatus/pull/4448
[#4449]: https://github.com/Latand/delegatus/pull/4449
[#4450]: https://github.com/Latand/delegatus/pull/4450
[#4452]: https://github.com/Latand/delegatus/pull/4452
[#4454]: https://github.com/Latand/delegatus/pull/4454
[#4455]: https://github.com/Latand/delegatus/pull/4455
[#4457]: https://github.com/Latand/delegatus/pull/4457
[#4458]: https://github.com/Latand/delegatus/pull/4458
[#4460]: https://github.com/Latand/delegatus/pull/4460
[#4462]: https://github.com/Latand/delegatus/pull/4462
[#4463]: https://github.com/Latand/delegatus/pull/4463
[#4465]: https://github.com/Latand/delegatus/pull/4465
[#4466]: https://github.com/Latand/delegatus/pull/4466
[#4467]: https://github.com/Latand/delegatus/pull/4467
[#4468]: https://github.com/Latand/delegatus/pull/4468
[#4469]: https://github.com/Latand/delegatus/pull/4469
[#4470]: https://github.com/Latand/delegatus/pull/4470
[#4471]: https://github.com/Latand/delegatus/pull/4471
[#4472]: https://github.com/Latand/delegatus/pull/4472
[#4473]: https://github.com/Latand/delegatus/pull/4473
[#4482]: https://github.com/Latand/delegatus/pull/4482
[#4484]: https://github.com/Latand/delegatus/pull/4484
[#4496]: https://github.com/Latand/delegatus/pull/4496
[#4497]: https://github.com/Latand/delegatus/pull/4497
[#4498]: https://github.com/Latand/delegatus/pull/4498
[#4500]: https://github.com/Latand/delegatus/pull/4500
[#4501]: https://github.com/Latand/delegatus/pull/4501
[#4502]: https://github.com/Latand/delegatus/pull/4502
[#4503]: https://github.com/Latand/delegatus/pull/4503
[#4506]: https://github.com/Latand/delegatus/pull/4506
[#4508]: https://github.com/Latand/delegatus/pull/4508
[#4509]: https://github.com/Latand/delegatus/pull/4509
[#4511]: https://github.com/Latand/delegatus/pull/4511
[#4513]: https://github.com/Latand/delegatus/pull/4513
[#4515]: https://github.com/Latand/delegatus/pull/4515
[#4517]: https://github.com/Latand/delegatus/pull/4517
[#4518]: https://github.com/Latand/delegatus/pull/4518
[#4519]: https://github.com/Latand/delegatus/pull/4519
[#4520]: https://github.com/Latand/delegatus/pull/4520
[#4521]: https://github.com/Latand/delegatus/pull/4521
[#4522]: https://github.com/Latand/delegatus/pull/4522
[#4523]: https://github.com/Latand/delegatus/pull/4523
[#4524]: https://github.com/Latand/delegatus/pull/4524
[#4528]: https://github.com/Latand/delegatus/pull/4528
[#4534]: https://github.com/Latand/delegatus/pull/4534
[#4538]: https://github.com/Latand/delegatus/pull/4538
[#4541]: https://github.com/Latand/delegatus/pull/4541
[#4545]: https://github.com/Latand/delegatus/pull/4545
[#4546]: https://github.com/Latand/delegatus/pull/4546
[#4548]: https://github.com/Latand/delegatus/pull/4548
[#4587]: https://github.com/Latand/delegatus/pull/4587
[#4588]: https://github.com/Latand/delegatus/pull/4588
[#4313]: https://github.com/Latand/delegatus/pull/4313
[#4461]: https://github.com/Latand/delegatus/pull/4461
[#4516]: https://github.com/Latand/delegatus/pull/4516
[#4527]: https://github.com/Latand/delegatus/pull/4527
[#4532]: https://github.com/Latand/delegatus/pull/4532
[#4533]: https://github.com/Latand/delegatus/pull/4533
[#4536]: https://github.com/Latand/delegatus/pull/4536
[#4542]: https://github.com/Latand/delegatus/pull/4542
[#4551]: https://github.com/Latand/delegatus/pull/4551
[#4552]: https://github.com/Latand/delegatus/pull/4552
[#4553]: https://github.com/Latand/delegatus/pull/4553
[#4555]: https://github.com/Latand/delegatus/pull/4555
[#4556]: https://github.com/Latand/delegatus/pull/4556
[#4558]: https://github.com/Latand/delegatus/pull/4558
[#4557]: https://github.com/Latand/delegatus/pull/4557
[#4563]: https://github.com/Latand/delegatus/pull/4563
[#4564]: https://github.com/Latand/delegatus/pull/4564
[#4565]: https://github.com/Latand/delegatus/pull/4565
[#4569]: https://github.com/Latand/delegatus/pull/4569
[#4570]: https://github.com/Latand/delegatus/pull/4570
[#4571]: https://github.com/Latand/delegatus/pull/4571
[#4573]: https://github.com/Latand/delegatus/pull/4573
[#4575]: https://github.com/Latand/delegatus/pull/4575
[#4576]: https://github.com/Latand/delegatus/pull/4576
[#4577]: https://github.com/Latand/delegatus/pull/4577
[#4578]: https://github.com/Latand/delegatus/pull/4578
[#4580]: https://github.com/Latand/delegatus/pull/4580
[#4582]: https://github.com/Latand/delegatus/pull/4582
[#4583]: https://github.com/Latand/delegatus/pull/4583
[#4584]: https://github.com/Latand/delegatus/pull/4584
[#4585]: https://github.com/Latand/delegatus/pull/4585
[#4586]: https://github.com/Latand/delegatus/pull/4586
[#4590]: https://github.com/Latand/delegatus/pull/4590
[#4591]: https://github.com/Latand/delegatus/pull/4591
[#4592]: https://github.com/Latand/delegatus/pull/4592
[#4596]: https://github.com/Latand/delegatus/pull/4596
[#4597]: https://github.com/Latand/delegatus/pull/4597
[#4598]: https://github.com/Latand/delegatus/pull/4598
[#4600]: https://github.com/Latand/delegatus/pull/4600
[#4602]: https://github.com/Latand/delegatus/pull/4602
[#4603]: https://github.com/Latand/delegatus/pull/4603
[#4604]: https://github.com/Latand/delegatus/pull/4604
[#4605]: https://github.com/Latand/delegatus/pull/4605
[#4205]: https://github.com/Latand/delegatus/pull/4205
[#4371]: https://github.com/Latand/delegatus/pull/4371
[#4535]: https://github.com/Latand/delegatus/pull/4535
[#4566]: https://github.com/Latand/delegatus/pull/4566
[#4606]: https://github.com/Latand/delegatus/pull/4606
[#4607]: https://github.com/Latand/delegatus/pull/4607
[#4608]: https://github.com/Latand/delegatus/pull/4608
[#4610]: https://github.com/Latand/delegatus/pull/4610
[#4611]: https://github.com/Latand/delegatus/pull/4611
[#4612]: https://github.com/Latand/delegatus/pull/4612
[#4613]: https://github.com/Latand/delegatus/pull/4613
[#4614]: https://github.com/Latand/delegatus/pull/4614
[#4615]: https://github.com/Latand/delegatus/pull/4615
[#4617]: https://github.com/Latand/delegatus/pull/4617
[#4620]: https://github.com/Latand/delegatus/pull/4620
[#4621]: https://github.com/Latand/delegatus/pull/4621
[#4622]: https://github.com/Latand/delegatus/pull/4622
[#4623]: https://github.com/Latand/delegatus/pull/4623
[#4624]: https://github.com/Latand/delegatus/pull/4624
[#4629]: https://github.com/Latand/delegatus/pull/4629
[#4631]: https://github.com/Latand/delegatus/pull/4631
[#4632]: https://github.com/Latand/delegatus/pull/4632
[#4633]: https://github.com/Latand/delegatus/pull/4633
[#4637]: https://github.com/Latand/delegatus/pull/4637
[#4638]: https://github.com/Latand/delegatus/pull/4638
[#4639]: https://github.com/Latand/delegatus/pull/4639
[#4640]: https://github.com/Latand/delegatus/pull/4640
[#4641]: https://github.com/Latand/delegatus/pull/4641
[#4642]: https://github.com/Latand/delegatus/pull/4642
[#4644]: https://github.com/Latand/delegatus/pull/4644
[#4645]: https://github.com/Latand/delegatus/pull/4645
[#4646]: https://github.com/Latand/delegatus/pull/4646
[#4647]: https://github.com/Latand/delegatus/pull/4647
[#4648]: https://github.com/Latand/delegatus/pull/4648
[#4649]: https://github.com/Latand/delegatus/pull/4649
[#4650]: https://github.com/Latand/delegatus/pull/4650
[#4651]: https://github.com/Latand/delegatus/pull/4651
[#4652]: https://github.com/Latand/delegatus/pull/4652
[#4653]: https://github.com/Latand/delegatus/pull/4653
[#4654]: https://github.com/Latand/delegatus/pull/4654
[#4655]: https://github.com/Latand/delegatus/pull/4655
[#4656]: https://github.com/Latand/delegatus/pull/4656
[#4658]: https://github.com/Latand/delegatus/pull/4658
[#4659]: https://github.com/Latand/delegatus/pull/4659
[#4660]: https://github.com/Latand/delegatus/pull/4660
[#4661]: https://github.com/Latand/delegatus/pull/4661
[#4663]: https://github.com/Latand/delegatus/pull/4663
[#4666]: https://github.com/Latand/delegatus/pull/4666
[#4680]: https://github.com/Latand/delegatus/pull/4680
[#4682]: https://github.com/Latand/delegatus/pull/4682
[#4684]: https://github.com/Latand/delegatus/pull/4684
[#4685]: https://github.com/Latand/delegatus/pull/4685
[#4686]: https://github.com/Latand/delegatus/pull/4686
[#4688]: https://github.com/Latand/delegatus/pull/4688
[#4479]: https://github.com/Latand/delegatus/pull/4479
[#4657]: https://github.com/Latand/delegatus/pull/4657
[#4662]: https://github.com/Latand/delegatus/pull/4662
[#4668]: https://github.com/Latand/delegatus/pull/4668
[#4669]: https://github.com/Latand/delegatus/pull/4669
[#4670]: https://github.com/Latand/delegatus/pull/4670
[#4676]: https://github.com/Latand/delegatus/pull/4676
[#4679]: https://github.com/Latand/delegatus/pull/4679
[#4687]: https://github.com/Latand/delegatus/pull/4687
[#4689]: https://github.com/Latand/delegatus/pull/4689
[#4690]: https://github.com/Latand/delegatus/pull/4690
[#4691]: https://github.com/Latand/delegatus/pull/4691
[#4693]: https://github.com/Latand/delegatus/pull/4693
[#4694]: https://github.com/Latand/delegatus/pull/4694
[#4695]: https://github.com/Latand/delegatus/pull/4695
[#4696]: https://github.com/Latand/delegatus/pull/4696
[#4698]: https://github.com/Latand/delegatus/pull/4698
[#4699]: https://github.com/Latand/delegatus/pull/4699
[#4700]: https://github.com/Latand/delegatus/pull/4700
[#4701]: https://github.com/Latand/delegatus/pull/4701
[#4703]: https://github.com/Latand/delegatus/pull/4703
[#4705]: https://github.com/Latand/delegatus/pull/4705
[#4706]: https://github.com/Latand/delegatus/pull/4706
[#4708]: https://github.com/Latand/delegatus/pull/4708
[#4709]: https://github.com/Latand/delegatus/pull/4709
[#4711]: https://github.com/Latand/delegatus/pull/4711
[#4713]: https://github.com/Latand/delegatus/pull/4713
[#4715]: https://github.com/Latand/delegatus/pull/4715
[#4719]: https://github.com/Latand/delegatus/pull/4719
[#4720]: https://github.com/Latand/delegatus/pull/4720
[#4721]: https://github.com/Latand/delegatus/pull/4721
[#4723]: https://github.com/Latand/delegatus/pull/4723
[#4724]: https://github.com/Latand/delegatus/pull/4724
[#4725]: https://github.com/Latand/delegatus/pull/4725
[#4726]: https://github.com/Latand/delegatus/pull/4726
[#4729]: https://github.com/Latand/delegatus/pull/4729
[#4730]: https://github.com/Latand/delegatus/pull/4730
[#4732]: https://github.com/Latand/delegatus/pull/4732
[#4733]: https://github.com/Latand/delegatus/pull/4733
[#4737]: https://github.com/Latand/delegatus/pull/4737
[#4738]: https://github.com/Latand/delegatus/pull/4738
[#4739]: https://github.com/Latand/delegatus/pull/4739
[#4740]: https://github.com/Latand/delegatus/pull/4740
[#4742]: https://github.com/Latand/delegatus/pull/4742
[#4743]: https://github.com/Latand/delegatus/pull/4743
[#4746]: https://github.com/Latand/delegatus/pull/4746
[#4747]: https://github.com/Latand/delegatus/pull/4747
[#4749]: https://github.com/Latand/delegatus/pull/4749
[#4750]: https://github.com/Latand/delegatus/pull/4750
[#4751]: https://github.com/Latand/delegatus/pull/4751
[#4753]: https://github.com/Latand/delegatus/pull/4753
[#4754]: https://github.com/Latand/delegatus/pull/4754
[#4758]: https://github.com/Latand/delegatus/pull/4758
[#4764]: https://github.com/Latand/delegatus/pull/4764
[#4765]: https://github.com/Latand/delegatus/pull/4765
[#4776]: https://github.com/Latand/delegatus/pull/4776
[#4780]: https://github.com/Latand/delegatus/pull/4780
[#4781]: https://github.com/Latand/delegatus/pull/4781
[#4782]: https://github.com/Latand/delegatus/pull/4782
[#4790]: https://github.com/Latand/delegatus/pull/4790
[#4805]: https://github.com/Latand/delegatus/pull/4805
[#4807]: https://github.com/Latand/delegatus/pull/4807
[#4817]: https://github.com/Latand/delegatus/pull/4817
[#4819]: https://github.com/Latand/delegatus/pull/4819
[#4820]: https://github.com/Latand/delegatus/pull/4820
[#4822]: https://github.com/Latand/delegatus/pull/4822
[#4825]: https://github.com/Latand/delegatus/pull/4825
[#4827]: https://github.com/Latand/delegatus/pull/4827
[#4829]: https://github.com/Latand/delegatus/pull/4829
[#4832]: https://github.com/Latand/delegatus/pull/4832
[#4836]: https://github.com/Latand/delegatus/pull/4836
[#4837]: https://github.com/Latand/delegatus/pull/4837
[#4845]: https://github.com/Latand/delegatus/pull/4845
[#4852]: https://github.com/Latand/delegatus/pull/4852
[#4853]: https://github.com/Latand/delegatus/pull/4853
[#4855]: https://github.com/Latand/delegatus/pull/4855
[#4856]: https://github.com/Latand/delegatus/pull/4856
[#4859]: https://github.com/Latand/delegatus/pull/4859
[#4860]: https://github.com/Latand/delegatus/pull/4860
[#4861]: https://github.com/Latand/delegatus/pull/4861
[#4863]: https://github.com/Latand/delegatus/pull/4863
[#4864]: https://github.com/Latand/delegatus/pull/4864
[#4865]: https://github.com/Latand/delegatus/pull/4865
[#4866]: https://github.com/Latand/delegatus/pull/4866
[#4868]: https://github.com/Latand/delegatus/pull/4868
[#4870]: https://github.com/Latand/delegatus/pull/4870
[#4872]: https://github.com/Latand/delegatus/pull/4872
[#4873]: https://github.com/Latand/delegatus/pull/4873
[#4874]: https://github.com/Latand/delegatus/pull/4874
[#4875]: https://github.com/Latand/delegatus/pull/4875
[#4876]: https://github.com/Latand/delegatus/pull/4876
[#4877]: https://github.com/Latand/delegatus/pull/4877
[#4878]: https://github.com/Latand/delegatus/pull/4878
[#4879]: https://github.com/Latand/delegatus/pull/4879
[#4880]: https://github.com/Latand/delegatus/pull/4880
[#4884]: https://github.com/Latand/delegatus/pull/4884
[#4885]: https://github.com/Latand/delegatus/pull/4885
[#4886]: https://github.com/Latand/delegatus/pull/4886
[#4887]: https://github.com/Latand/delegatus/pull/4887
[#4888]: https://github.com/Latand/delegatus/pull/4888
[#4890]: https://github.com/Latand/delegatus/pull/4890
[#4894]: https://github.com/Latand/delegatus/pull/4894
[#4895]: https://github.com/Latand/delegatus/pull/4895
[#4901]: https://github.com/Latand/delegatus/pull/4901
[#4904]: https://github.com/Latand/delegatus/pull/4904
[#4905]: https://github.com/Latand/delegatus/pull/4905
[#4906]: https://github.com/Latand/delegatus/pull/4906
[#4907]: https://github.com/Latand/delegatus/pull/4907
[#4909]: https://github.com/Latand/delegatus/pull/4909
[#4911]: https://github.com/Latand/delegatus/pull/4911
[#4918]: https://github.com/Latand/delegatus/pull/4918
[#4927]: https://github.com/Latand/delegatus/pull/4927
[#4929]: https://github.com/Latand/delegatus/pull/4929
[#4930]: https://github.com/Latand/delegatus/pull/4930
[#4939]: https://github.com/Latand/delegatus/pull/4939
[#5199]: https://github.com/Latand/delegatus/issues/5199
[#4529]: https://github.com/Latand/delegatus/pull/4529
[#4692]: https://github.com/Latand/delegatus/pull/4692
[#4722]: https://github.com/Latand/delegatus/pull/4722
[#5225]: https://github.com/Latand/delegatus/pull/5225
[#5232]: https://github.com/Latand/delegatus/pull/5232
[#5246]: https://github.com/Latand/delegatus/pull/5246
[#5263]: https://github.com/Latand/delegatus/pull/5263
[#5282]: https://github.com/Latand/delegatus/pull/5282
[#5283]: https://github.com/Latand/delegatus/pull/5283
[#5291]: https://github.com/Latand/delegatus/pull/5291
[#5293]: https://github.com/Latand/delegatus/pull/5293
[#5334]: https://github.com/Latand/delegatus/pull/5334
[#5335]: https://github.com/Latand/delegatus/pull/5335
[#5340]: https://github.com/Latand/delegatus/pull/5340
[#5342]: https://github.com/Latand/delegatus/pull/5342
[#5345]: https://github.com/Latand/delegatus/pull/5345
[#5350]: https://github.com/Latand/delegatus/pull/5350
[#5358]: https://github.com/Latand/delegatus/pull/5358
[#5362]: https://github.com/Latand/delegatus/pull/5362
[#5371]: https://github.com/Latand/delegatus/pull/5371
[#5377]: https://github.com/Latand/delegatus/pull/5377
[#5378]: https://github.com/Latand/delegatus/pull/5378
[#5381]: https://github.com/Latand/delegatus/pull/5381
[#5384]: https://github.com/Latand/delegatus/pull/5384
[#5389]: https://github.com/Latand/delegatus/pull/5389
[#5390]: https://github.com/Latand/delegatus/pull/5390
[#5403]: https://github.com/Latand/delegatus/pull/5403
[#5404]: https://github.com/Latand/delegatus/pull/5404
[#5406]: https://github.com/Latand/delegatus/pull/5406
[#5409]: https://github.com/Latand/delegatus/pull/5409
[#5410]: https://github.com/Latand/delegatus/pull/5410
[#5412]: https://github.com/Latand/delegatus/pull/5412
[#5414]: https://github.com/Latand/delegatus/pull/5414
[#5415]: https://github.com/Latand/delegatus/pull/5415
[#5424]: https://github.com/Latand/delegatus/pull/5424
[#5428]: https://github.com/Latand/delegatus/pull/5428
[#5430]: https://github.com/Latand/delegatus/pull/5430
[#5432]: https://github.com/Latand/delegatus/pull/5432
[#5437]: https://github.com/Latand/delegatus/pull/5437
[#5438]: https://github.com/Latand/delegatus/pull/5438
[#5439]: https://github.com/Latand/delegatus/pull/5439
[#5440]: https://github.com/Latand/delegatus/pull/5440
[#5443]: https://github.com/Latand/delegatus/pull/5443
[#5444]: https://github.com/Latand/delegatus/pull/5444
[#5445]: https://github.com/Latand/delegatus/pull/5445
[#5446]: https://github.com/Latand/delegatus/pull/5446
[#5447]: https://github.com/Latand/delegatus/pull/5447
[#5450]: https://github.com/Latand/delegatus/pull/5450
[#5451]: https://github.com/Latand/delegatus/pull/5451
[#5454]: https://github.com/Latand/delegatus/pull/5454
[#5455]: https://github.com/Latand/delegatus/pull/5455
[#5459]: https://github.com/Latand/delegatus/pull/5459
[#5461]: https://github.com/Latand/delegatus/pull/5461
[#5463]: https://github.com/Latand/delegatus/pull/5463
[#5464]: https://github.com/Latand/delegatus/pull/5464
[#5467]: https://github.com/Latand/delegatus/pull/5467
[#5468]: https://github.com/Latand/delegatus/pull/5468
[#5470]: https://github.com/Latand/delegatus/pull/5470
[#5475]: https://github.com/Latand/delegatus/pull/5475
[#5479]: https://github.com/Latand/delegatus/pull/5479
[#5480]: https://github.com/Latand/delegatus/pull/5480
[#5496]: https://github.com/Latand/delegatus/pull/5496
[#5499]: https://github.com/Latand/delegatus/pull/5499
[#5502]: https://github.com/Latand/delegatus/pull/5502
[#5504]: https://github.com/Latand/delegatus/pull/5504
[#5505]: https://github.com/Latand/delegatus/pull/5505
[#5506]: https://github.com/Latand/delegatus/pull/5506
[#5511]: https://github.com/Latand/delegatus/pull/5511
[#5512]: https://github.com/Latand/delegatus/pull/5512
[#5523]: https://github.com/Latand/delegatus/pull/5523
[#5524]: https://github.com/Latand/delegatus/pull/5524
[#5525]: https://github.com/Latand/delegatus/pull/5525
[#5528]: https://github.com/Latand/delegatus/pull/5528
[#5529]: https://github.com/Latand/delegatus/pull/5529
[#5532]: https://github.com/Latand/delegatus/pull/5532
[#5533]: https://github.com/Latand/delegatus/pull/5533
[#5535]: https://github.com/Latand/delegatus/pull/5535
[#5547]: https://github.com/Latand/delegatus/pull/5547
[#5561]: https://github.com/Latand/delegatus/pull/5561
[#5565]: https://github.com/Latand/delegatus/pull/5565
[#5567]: https://github.com/Latand/delegatus/pull/5567
[#4619]: https://github.com/Latand/delegatus/pull/4619
[#4792]: https://github.com/Latand/delegatus/pull/4792
[#5160]: https://github.com/Latand/delegatus/pull/5160
[#5205]: https://github.com/Latand/delegatus/pull/5205
[#5209]: https://github.com/Latand/delegatus/pull/5209
[#5236]: https://github.com/Latand/delegatus/pull/5236
[#5247]: https://github.com/Latand/delegatus/pull/5247
[#5264]: https://github.com/Latand/delegatus/pull/5264
[#5278]: https://github.com/Latand/delegatus/pull/5278
[#5280]: https://github.com/Latand/delegatus/pull/5280
[#5302]: https://github.com/Latand/delegatus/pull/5302
[#5319]: https://github.com/Latand/delegatus/pull/5319
[#5333]: https://github.com/Latand/delegatus/pull/5333
[#5337]: https://github.com/Latand/delegatus/pull/5337
[#5341]: https://github.com/Latand/delegatus/pull/5341
[#5349]: https://github.com/Latand/delegatus/pull/5349
[#5352]: https://github.com/Latand/delegatus/pull/5352
[#5361]: https://github.com/Latand/delegatus/pull/5361
[#5366]: https://github.com/Latand/delegatus/pull/5366
[#5367]: https://github.com/Latand/delegatus/pull/5367
[#5368]: https://github.com/Latand/delegatus/pull/5368
[#5382]: https://github.com/Latand/delegatus/pull/5382
[#5397]: https://github.com/Latand/delegatus/pull/5397
[#5398]: https://github.com/Latand/delegatus/pull/5398
[#5426]: https://github.com/Latand/delegatus/pull/5426
[#5465]: https://github.com/Latand/delegatus/pull/5465
[#5472]: https://github.com/Latand/delegatus/pull/5472
[#5474]: https://github.com/Latand/delegatus/pull/5474
[#5489]: https://github.com/Latand/delegatus/pull/5489
[#5494]: https://github.com/Latand/delegatus/pull/5494
[#5498]: https://github.com/Latand/delegatus/pull/5498
[#5501]: https://github.com/Latand/delegatus/pull/5501
[#5508]: https://github.com/Latand/delegatus/pull/5508
[#5510]: https://github.com/Latand/delegatus/pull/5510
[#5518]: https://github.com/Latand/delegatus/pull/5518
[#5520]: https://github.com/Latand/delegatus/pull/5520
[#5521]: https://github.com/Latand/delegatus/pull/5521
[#5550]: https://github.com/Latand/delegatus/pull/5550
[#5552]: https://github.com/Latand/delegatus/pull/5552
[#5562]: https://github.com/Latand/delegatus/pull/5562
[#5564]: https://github.com/Latand/delegatus/pull/5564
[#5566]: https://github.com/Latand/delegatus/pull/5566
[#5571]: https://github.com/Latand/delegatus/pull/5571
[#5572]: https://github.com/Latand/delegatus/pull/5572
[#5573]: https://github.com/Latand/delegatus/pull/5573
[#5574]: https://github.com/Latand/delegatus/pull/5574
[#5575]: https://github.com/Latand/delegatus/pull/5575
[#5577]: https://github.com/Latand/delegatus/pull/5577
[#5580]: https://github.com/Latand/delegatus/pull/5580
[#5581]: https://github.com/Latand/delegatus/pull/5581
[#5583]: https://github.com/Latand/delegatus/pull/5583
[#5584]: https://github.com/Latand/delegatus/pull/5584
[#5585]: https://github.com/Latand/delegatus/pull/5585
[#5586]: https://github.com/Latand/delegatus/pull/5586
[#5588]: https://github.com/Latand/delegatus/pull/5588
[#5589]: https://github.com/Latand/delegatus/pull/5589
[#5591]: https://github.com/Latand/delegatus/pull/5591
[#5596]: https://github.com/Latand/delegatus/pull/5596
[#5597]: https://github.com/Latand/delegatus/pull/5597
[#5599]: https://github.com/Latand/delegatus/pull/5599
[#5600]: https://github.com/Latand/delegatus/pull/5600
[#5605]: https://github.com/Latand/delegatus/pull/5605
[#5606]: https://github.com/Latand/delegatus/pull/5606
[#5612]: https://github.com/Latand/delegatus/pull/5612
[#5613]: https://github.com/Latand/delegatus/pull/5613
[#5614]: https://github.com/Latand/delegatus/pull/5614
[#5616]: https://github.com/Latand/delegatus/pull/5616
[#5619]: https://github.com/Latand/delegatus/pull/5619
[#5621]: https://github.com/Latand/delegatus/pull/5621
[#5624]: https://github.com/Latand/delegatus/pull/5624
[#5625]: https://github.com/Latand/delegatus/pull/5625
[#5626]: https://github.com/Latand/delegatus/pull/5626
[#5627]: https://github.com/Latand/delegatus/pull/5627
[#5628]: https://github.com/Latand/delegatus/pull/5628
[#5629]: https://github.com/Latand/delegatus/pull/5629
[#5632]: https://github.com/Latand/delegatus/pull/5632
[#5633]: https://github.com/Latand/delegatus/pull/5633
[#5634]: https://github.com/Latand/delegatus/pull/5634
[#5635]: https://github.com/Latand/delegatus/pull/5635
[#5636]: https://github.com/Latand/delegatus/pull/5636
[#5637]: https://github.com/Latand/delegatus/pull/5637
[#5640]: https://github.com/Latand/delegatus/pull/5640
[#5641]: https://github.com/Latand/delegatus/pull/5641
[#5642]: https://github.com/Latand/delegatus/pull/5642
[#5643]: https://github.com/Latand/delegatus/pull/5643
[#5644]: https://github.com/Latand/delegatus/pull/5644
[#5645]: https://github.com/Latand/delegatus/pull/5645
[#5646]: https://github.com/Latand/delegatus/pull/5646
[#5651]: https://github.com/Latand/delegatus/pull/5651
[#5652]: https://github.com/Latand/delegatus/pull/5652
[#5658]: https://github.com/Latand/delegatus/pull/5658
[#5659]: https://github.com/Latand/delegatus/pull/5659
[#5660]: https://github.com/Latand/delegatus/pull/5660
[#5662]: https://github.com/Latand/delegatus/pull/5662
[#5669]: https://github.com/Latand/delegatus/pull/5669
[#5670]: https://github.com/Latand/delegatus/pull/5670
[#5671]: https://github.com/Latand/delegatus/pull/5671
[#5673]: https://github.com/Latand/delegatus/pull/5673
[#5685]: https://github.com/Latand/delegatus/pull/5685
[#5688]: https://github.com/Latand/delegatus/pull/5688
[#5694]: https://github.com/Latand/delegatus/pull/5694
[#5707]: https://github.com/Latand/delegatus/pull/5707
[#5517]: https://github.com/Latand/delegatus/pull/5517
[#5578]: https://github.com/Latand/delegatus/pull/5578
[#5582]: https://github.com/Latand/delegatus/pull/5582
[#5631]: https://github.com/Latand/delegatus/pull/5631
[#5611]: https://github.com/Latand/delegatus/pull/5611
[#5656]: https://github.com/Latand/delegatus/pull/5656
[#5657]: https://github.com/Latand/delegatus/pull/5657
[#5661]: https://github.com/Latand/delegatus/pull/5661
[#5674]: https://github.com/Latand/delegatus/pull/5674
[#5675]: https://github.com/Latand/delegatus/pull/5675
[#5676]: https://github.com/Latand/delegatus/pull/5676
[#5677]: https://github.com/Latand/delegatus/pull/5677
[#5681]: https://github.com/Latand/delegatus/pull/5681
[#5684]: https://github.com/Latand/delegatus/pull/5684
[#5690]: https://github.com/Latand/delegatus/pull/5690
[#5374]: https://github.com/Latand/delegatus/pull/5374
[#5716]: https://github.com/Latand/delegatus/pull/5716
[#5740]: https://github.com/Latand/delegatus/pull/5740
[#5741]: https://github.com/Latand/delegatus/pull/5741
[#5732]: https://github.com/Latand/delegatus/pull/5732
