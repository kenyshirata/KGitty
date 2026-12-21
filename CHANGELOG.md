# Changelog
## 0.2.39 — 2026-12-21
- Open With lists Kiro among the editors and shows the two programs used most recently at the top.
## 0.2.38 — 2026-12-21
- The release now carries the macOS disk images for both Apple Silicon (arm64) and Intel (x64); 0.2.37 only had arm64.
## 0.2.37 — 2026-12-21
- Open With in the file right-click menu is now a submenu listing the editors found on the machine (VS Code, Cursor, Notepad++, Sublime Text, Xcode, JetBrains IDEs, TextEdit...), ending with Choose App...
## 0.2.36 — 2026-12-21
- File right-click menu redone: Open, Open With, Diff in VS Code, Show in File Explorer, Reset File To (state at / before a commit), Blame/Timeline, History, Show in File Tree, Save as, Copy Path and Copy Full Path. Files in Unstaged and Staged also get Stage, Unstage and Discard changes.
- macOS: the menus are in the system menu bar and the window buttons no longer cover the top bar.
- macOS: update checks no longer fail with a missing latest-mac.yml; Download opens the release page, which now also carries the macOS disk images.
## 0.2.35 — 2026-12-21
- Fast-forward other branches: right-click a local branch that is only behind its upstream and choose Fast-forward, or Fast-forward all branches. No checkout is needed and history is never rewritten.
- Conflicts now open in KGitty's own editor by default, even if Git has a merge.tool configured (common on macOS). The Merge tool button of the banner is now Resolve. Preferences has a new option to use the external tool instead.
- README: how to run and build the .dmg on macOS.
## 0.2.34 — 2026-12-21
- Fixed: switching tabs while a refresh was running could show the previous tab's branches, history and changes in the new tab.
- Automatic fetch also runs when you open a tab or return to the window (at most once a minute per repository), so the pull/push counters stay current.
- A failed automatic fetch (offline, sign-in needed) is retried after a minute instead of ten.

## 0.2.33 — 2026-12-03
- Create Branch dialog: shows where the branch starts, validates the name (existing or invalid names are refused), '/' creates folders and "Check out after create" is remembered.

## 0.2.32 — 2026-12-02
- Preferences › Updates shows the changelog of every version (the installed one is marked).

## 0.2.31 — 2026-12-02
- Operations are now per tab: while a commit hook (husky, lint…) or another command runs in one project, the other tabs stay usable and can run their own operations.
- A tab with a running operation shows a spinner; going back to it shows the elapsed time and the live output again.
- Automatic push after a commit is skipped (with a notice) if you changed tab while the commit ran.

## 0.2.30 — 2026-12-01
- Pull dialog: remote and branch (both searchable), "Rebase instead of merge" and "Stash and reapply local changes".

## 0.2.29 — 2026-12-01
- A failing pre-commit hook now stops the spinner and the timer immediately; the error is shown in the dialog.

## 0.2.28 — 2026-12-01
- The Branch and To drop-downs of the Push dialog have a search box, with keyboard navigation.

## 0.2.27 — 2026-12-01
- The badge of a branch that is not on the remote no longer has a dashed border.

## 0.2.26 — 2026-12-01
- All Commits opens on the latest commit of the current branch instead of an empty panel.
- Branches that do not exist on the remote yet are marked: a "new" tag in the sidebar and a local-branch icon in the commit list.
- Fixed remote branches being shown as local when the log loaded before the refs.

## 0.2.25 — 2026-12-01
- Push dialog: branch, destination (new or existing remote branch), tracking reference, all tags and force push (with lease).
- Preferences › General: "Show Git output in real time" (off by default) shows the git output, including hooks, while a command runs.
- Visual feedback while a command runs: moving bar, spinner with elapsed time and a spinner on the Commit button.

## 0.2.24 — 2026-12-01
- Pasting a multi-line message into the commit subject keeps the first line there and moves the rest to the description.

## 0.2.23 — 2026-11-30
- Diff: no checkboxes or +/- signs. Select text over changed lines to stage, unstage or discard just those lines; hovering a hunk outlines it and shows Stage / Discard (or Unstage).

## 0.2.22 — 2026-11-30
- Diff: old and new line numbers on the left; the file header (diff --git, index, ---, +++) is hidden.
- Shortcuts swapped: Ctrl+1 shows Local Changes and Ctrl+2 shows All Commits.

## 0.2.21 — 2026-11-30
- Fuller branch context menu: push, push and create a pull request, interactive rebase onto a branch, new branch / tag from a branch, change tracking, rename, copy name and keyboard shortcuts.

## 0.2.20 — 2026-11-30
- Loading feedback when a repository opens or refreshes (progress bar and a message where the commits will appear).

## 0.2.19 — 2026-11-27
- Electron 45 and security hardening (stricter navigation, content security policy, symlink-safe file access).
- Stash menu with recent stashes and "Save snapshot"; faster refresh on large repositories.

## 0.2.18 — 2026-11-26
- README screenshots and an up-to-date feature list.

## 0.2.17 — 2026-11-26
- Double-click to check out works with the real mouse, in both the sidebar and the commit list.

## 0.2.16 — 2026-11-26
- Double-click a commit to check out its branch.

## 0.2.15 — 2026-11-26
- Column order: branches, message, author, id, date; the date now includes the time.
- Ahead/behind counters are aligned to the right in the sidebar.

## 0.2.14 — 2026-11-26
- Branching menu next to the Branch button: new worktree and lean branching.

## 0.2.13 — 2026-11-26
- Conflict resolver: pick whole sides or single lines, edit the result, jump between conflicts.
- Delete key discards the selected unstaged files (with confirmation).
- Preferences › Sidebar: choose, reorder (drag and drop) and hide sidebar sections; branch filter box.

## 0.2.12 — 2026-11-26
- Commit search moved into the sidebar (message, author, path and diff content).

## 0.2.11 — 2026-11-26
- Tab context menu: close, open in, rename, colour and move to a workspace.

## 0.2.10 — 2026-11-26
- Collapsible sidebar sections; the bulk-delete branches button was removed.

## 0.2.9 — 2026-11-26
- New repositories open on All Commits.
- Preferences › General: Source Code Folder.

## 0.2.8 — 2026-11-26
- Menus and the centred title now share the top bar.

## 0.2.7 — 2026-11-25
- Fixed a black window in the installed build.

## 0.2.6 — 2026-11-25
- Full history, multi-select of files, tab reordering and toolbar icon packs.

## 0.2.5 — 2026-11-25
- New app icon and the MIT license.

## 0.2.4 — 2026-11-25
- Commit tab width fix; collapse / expand all folders.

## 0.2.3 — 2026-11-25
- Tab list view, Appearance preferences and commit box refinements.

## 0.2.2 — 2026-11-25
- Toolbar and commit box redesign, About details.

## 0.2.1 — 2026-11-25
- The update access token setting was removed.

## 0.2.0 — 2026-11-25
- First public release: repository manager, workspaces, automatic updates and interface translations.
