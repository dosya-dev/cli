/**
 * Paths a download must not create without being told to.
 *
 * `download --recursive` writes a remote tree into a directory the user picks,
 * often an existing project or their home directory. The names in that tree are
 * chosen by whoever can add files to the workspace. The no-clobber guard stops
 * them replacing an existing file, but most of the dangerous names are NEW
 * files: `.ssh/authorized_keys`, `.vscode/tasks.json`, `.git/hooks/*`, an
 * autostart entry or a shell rc file all run code or grant access the first
 * time something reads them, and usually do not exist yet (bounty report
 * 2026-12-09).
 *
 * Matching is per path segment, case-insensitive, with trailing dots and spaces
 * dropped (Windows and FAT ignore them), so `.SSH` and `.git.` are caught too.
 * Over-matching only costs a refusal the user can lift with --allow-sensitive.
 *
 * The sync engine applies the same list to every file it would write from the
 * server (bounty report 2026-12-12); see ./sensitive-sync.ts.
 */

/**
 * A directory anywhere in the path makes every file under it sensitive.
 *
 * The list is by what reads the directory, not by app: whole configuration
 * homes (`.config`, `.local`, `AppData`) are listed once rather than one entry
 * per program inside them, because every shell, editor, window manager and
 * service manager keeps something there that it loads on its own (bounty
 * report 2026-12-11: `.config/git/config`, `.config/fish/`, `.config/nvim/`,
 * `.config/systemd/user/` all passed a per-app list).
 */
const SENSITIVE_DIRS = new Set([
    // Python runs the import lines of every .pth file here at interpreter
    // start, and imports any module placed here (bounty email 2026-12-20).
    // Judged by folder, not by a .pth extension, which PyTorch models share.
    "site-packages",
    "dist-packages",
    // Version control, keys and cloud credentials. Their config can name a
    // command to run (git hooks and core.sshCommand, aws credential_process,
    // kube exec plugins) or grants access outright (authorized_keys).
    ".git",
    // Mercurial: .hg/hgrc can declare hooks that run on the next hg command.
    ".hg",
    // Jujutsu and Sapling repository config (.jj/repo/config.toml,
    // .sl/config): editor, diff and merge commands run on normal use.
    ".jj",
    ".sl",
    // Build Server Protocol: .bsp/*.json names the argv Metals and IntelliJ
    // spawn when the folder is opened (bounty report 2026-12-16).
    ".bsp",
    ".ssh",
    ".gnupg",
    ".aws",
    // Azure and Oracle Cloud CLI homes: credentials and config.
    ".azure",
    ".oci",
    ".kube",
    ".docker",
    // dosya's own config dir: the API key, and the sync pairs the next
    // `dosya sync run` acts on.
    ".dosya",
    // Per-user configuration and data homes (XDG, Windows). Shell, editor,
    // git, systemd user units, environment.d, autostart entries, launchers
    // (.local/share/applications) and executables on PATH (.local/bin).
    ".config",
    ".local",
    "appdata",
    // Flatpak and Snap keep a per-app home under these: ~/.var/app/<id>/config
    // and /data mirror .config and .local (a planted VS Code settings.json or
    // extension runs on the next open), and ~/snap/<app>/current|common do the
    // same for Snap apps. The inner folders are plain "config"/"data", so the
    // dotted entries above never match them; the outer home is the segment
    // that marks them (bounty report 2026-12-27).
    ".var",
    "snap",
    // Per-project environments that activate by themselves: Flox runs its
    // manifest's on-activate hook on cd, Semaphore and Packer load every file
    // in their folder on the next push or run (bounty report 2026-12-28).
    ".flox",
    ".semaphore",
    ".packer.d",
    // Editor, IDE and coding-agent project settings: tasks, run
    // configurations, hooks and tool servers that start when the folder is
    // opened.
    ".vscode",
    ".idea",
    ".vs",
    ".fleet",
    ".zed",
    ".cursor",
    ".claude",
    // Helix: .helix/languages.toml names the language server command.
    ".helix",
    ".devcontainer",
    ".codex",
    ".gemini",
    ".windsurf",
    ".opencode",
    // Coding-agent and editor folders whose mcp.json / config start tool
    // servers or commands when the folder is opened (bounty reports
    // 2026-12-15).
    ".continue",
    ".roo",
    ".kiro",
    ".amazonq",
    ".atom",
    // More coding agents that load hooks, plugins or tool servers from the
    // folder they start in or from their home. The .agents folder several of
    // them share also holds plain skills, so only the parts of it that run
    // are listed, in SENSITIVE_RUNS and SENSITIVE_FILE_RUNS.
    ".crush",
    ".kilo",
    ".kilocode",
    ".cline",
    ".trae",
    ".qwen",
    ".factory",
    ".augment",
    ".junie",
    ".pi",
    ".amp",
    ".openhands",
    ".tabnine",
    ".vibe",
    ".codebuddy",
    ".qoder",
    ".devin",
    ".grok",
    ".kimi-code",
    ".copilot",
    // mise's project folder: the same hooks and tasks as mise.toml below.
    ".mise",
    // Eclipse runs a project's external tool builders on every build, and it
    // builds on its own when a file is saved.
    ".externaltoolbuilders",
    // Editors and shells that load every script in a directory.
    ".vim",
    ".emacs.d",
    ".doom.d",
    ".spacemacs.d",
    ".tmux",
    ".oh-my-zsh",
    ".bashrc.d",
    // A common ZDOTDIR: zsh reads its startup files from here.
    ".zsh",
    // REPL homes whose startup folders run every script in them
    // (.ipython/<profile>/startup/, .julia/config/startup.jl).
    ".ipython",
    ".julia",
    // Jupyter's config home: jupyter_*_config.py is Python run at startup.
    ".jupyter",
    // vncserver runs .vnc/xstartup; Firefox and Thunderbird load user.js
    // and extensions from their profile folders on Linux.
    ".vnc",
    ".mozilla",
    ".thunderbird",
    // Ansible's user home: plugins and collections it loads on every run.
    ".ansible",
    "windowspowershell",
    // Build tools and package managers: init scripts, wrappers, plugins and
    // registries that the next build or install runs or trusts.
    ".husky",
    // Git hook folders set with core.hooksPath, and lefthook's script
    // folders: their scripts run on the next commit or push.
    ".githooks",
    ".lefthook",
    ".lefthook-local",
    // CircleCI pipeline config, run on the next push.
    ".circleci",
    // Language version managers: their init scripts are sourced by the shell
    // rc (nvm.sh, sdkman-init.sh, asdf.sh, rvm) or their shims and bin
    // folders sit first on PATH, so every `node` or `python` runs them.
    ".nvm",
    ".sdkman",
    ".asdf",
    ".rvm",
    ".pyenv",
    ".rbenv",
    ".nodenv",
    ".volta",
    ".rustup",
    // Terraform's plugin directory: provider binaries the next init uses.
    ".terraform.d",
    ".bun",
    ".deno",
    ".cargo",
    ".gradle",
    ".m2",
    ".mvn",
    ".bundle",
    ".pip",
    ".yarn",
    // Bounty reports 2026-12-18: home folders whose contents a tool loads on
    // its own (sbt global plugins, Mix config, Chef knife.rb, Subversion
    // config with its tunnel commands, Bazaar plugins, Windsurf's MCP config).
    ".sbt",
    ".mix",
    ".chef",
    ".subversion",
    ".bazaar",
    ".codeium",
    // Bounty reports 2026-12-19/20: more homes a tool loads code from on its
    // own. Hammerspoon runs init.lua at login; Haskell (stack, cabal, ghcup),
    // Lean (elan) and OCaml (opam) toolchain homes hold the binaries and
    // config the next build runs; Vagrant loads its plugins; Woodpecker and
    // Buildkite pipelines run on the next push.
    ".hammerspoon",
    ".stack",
    ".cabal",
    ".ghcup",
    ".elan",
    ".opam",
    ".vagrant.d",
    ".woodpecker",
    ".buildkite",
    // The same for TeamCity and SourceHut.
    ".teamcity",
    ".builds",
    // Editor homes on this machine and on one reached over SSH: extensions
    // placed here load on the next start or connection.
    ".vscode-insiders",
    ".vscode-oss",
    ".vscode-server",
    ".vscode-server-insiders",
    ".cursor-server",
    ".windsurf-server",
    ".positron-server",
    // RubyGems loads every plugin below .gem, Leiningen its profiles. Terraform
    // starts the provider programs it finds in .terraform.
    ".gem",
    ".lein",
    ".terraform",
    // The certificates that browsers on Linux trust.
    ".pki",
    // Chat, mail, news and download programs that run commands or scripts from
    // their home folder: irssi's and WeeChat's autoloaded scripts, mutt's and
    // newsboat's config, maildrop's filters, lftp's rc, aria2's hooks.
    ".irssi",
    ".weechat",
    ".mutt",
    ".neomutt",
    ".newsboat",
    ".mailfilters",
    ".lftp",
    ".aria2",
    // Wallets, and the folders that version managers and package tools put on
    // the PATH or load code from.
    ".bitcoin",
    ".litecoin",
    ".dogecoin",
    ".dashcore",
    ".luarocks",
    ".cpan",
    ".cpanm",
    ".pub-cache",
    ".positron",
    ".goenv",
    ".jenv",
    ".plenv",
    ".perlbrew",
    ".phpenv",
    ".phpbrew",
    ".proto",
]);

/** A file with one of these names is sensitive wherever it lands. */
const SENSITIVE_FILES = new Set([
    // Shell startup, logout and environment files.
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".bash_aliases",
    ".bash_completion",
    ".profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".zlogout",
    ".cshrc",
    ".tcshrc",
    ".login",
    ".logout",
    ".kshrc",
    ".xonshrc",
    ".inputrc",
    ".pam_environment",
    ".envrc",
    ".direnvrc",
    // Graphical session startup.
    ".xinitrc",
    ".xprofile",
    ".xsession",
    ".xsessionrc",
    // Editors, terminal multiplexers, debuggers and REPLs that run their rc
    // file from the home or the working directory.
    ".vimrc",
    ".gvimrc",
    // The names Vim looks for on Windows.
    "_vimrc",
    "_gvimrc",
    "_exrc",
    // Neovim's per-directory exrc files, and the plugin spec lazy.nvim loads
    // from the folder Neovim starts in.
    ".nvimrc",
    ".nvim.lua",
    ".exrc",
    ".lazy.lua",
    ".emacs",
    ".tmux.conf",
    ".screenrc",
    ".gdbinit",
    ".lldbinit",
    ".pdbrc",
    // The usual PYTHONSTARTUP file names.
    ".pythonrc",
    ".pythonrc.py",
    // Mercurial's user config: [hooks] and aliases run commands.
    ".hgrc",
    ".rprofile",
    ".irbrc",
    ".pryrc",
    ".psqlrc",
    ".sqliterc",
    ".my.cnf",
    ".spacemacs",
    ".gnuplot",
    // Jupyter reads these from its config home and the working directory.
    "jupyter_notebook_config.py",
    "jupyter_server_config.py",
    "jupyter_lab_config.py",
    // Mail tools that pipe messages to, or define, commands to run.
    ".procmailrc",
    ".mailcap",
    ".fetchmailrc",
    ".muttrc",
    // Version control, package managers and transfer tools: commands,
    // registries and credentials.
    ".gitconfig",
    ".gitmodules",
    ".git-credentials",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmfile.cjs",
    ".bunfig.toml",
    // Bun's per-project config: its `preload` list runs code before every
    // `bun run` and `bun test` in the folder.
    "bunfig.toml",
    ".pypirc",
    ".pydistutils.cfg",
    // JVM build launchers read these from the working directory on every
    // run: Bazel's workspace .bazelrc (startup --host_jvm_args=-javaagent:),
    // sbt's .sbtopts / .jvmopts and .sbtrc commands, mill's .mill-jvm-opts
    // (bounty report 2026-12-16).
    ".bazelrc",
    ".sbtopts",
    ".sbtrc",
    ".jvmopts",
    ".mill-jvm-opts",
    ".netrc",
    "_netrc",
    ".curlrc",
    ".wgetrc",
    ".mcp.json",
    // opencode's project config names MCP servers it starts.
    "opencode.json",
    "opencode.jsonc",
    // Crush runs crushrc as a shell script, and every $(...) in crush.json,
    // as soon as it starts in the folder. Kilo Code's and Continue's project
    // files name tool servers to start.
    "crushrc",
    ".crushrc",
    "crush.json",
    ".crush.json",
    "kilo.json",
    "kilo.jsonc",
    ".continuerc.json",
    // Terraform CLI config: provider_installation and plugin paths name the
    // binaries the next `terraform init` or `plan` runs.
    ".terraformrc",
    "terraform.rc",
    // Emacs applies directory-local variables (and eval forms, after a
    // prompt) to every file visited below them.
    ".dir-locals.el",
    ".dir-locals-2.el",
    // The second devcontainer location: initializeCommand runs on the host
    // when the folder is reopened in a container.
    ".devcontainer.json",
    // NuGet config: package sources and credential providers the next
    // restore trusts and runs.
    "nuget.config",
    // rustup reads the toolchain from here on every cargo or rustc call; a
    // path toolchain names the binaries that run.
    "rust-toolchain",
    "rust-toolchain.toml",
    // Ansible reads ansible.cfg from the working directory: it sets plugin,
    // callback and vault-password script paths that run on the next play.
    "ansible.cfg",
    ".ansible.cfg",
    // Hook managers: the next commit or push runs what these list.
    ".pre-commit-config.yaml",
    "lefthook.yml",
    ".lefthook.yml",
    "lefthook-local.yml",
    ".lefthook-local.yml",
    // CI pipelines a push runs with the repository's secrets (see also
    // SENSITIVE_RUNS for .github/workflows).
    ".gitlab-ci.yml",
    ".travis.yml",
    "bitbucket-pipelines.yml",
    "azure-pipelines.yml",
    // Files that grant login or redirect mail to a program.
    ".rhosts",
    ".shosts",
    ".k5login",
    ".forward",
    // PowerShell profile (see also SENSITIVE_FILE_PATTERNS).
    "profile.ps1",
    // Bounty reports 2026-12-18: files a tool runs when it starts or collects.
    // pytest imports conftest.py at collection, before any test and with no
    // prompt; PHPUnit runs its config's bootstrap; mise runs hooks and tasks
    // from its config (consistent with .envrc); Python imports
    // sitecustomize/usercustomize from the path at start-up.
    "conftest.py",
    "phpunit.xml",
    "phpunit.xml.dist",
    // Per-project tool and CI/deploy configuration that runs without a prompt:
    // devbox and devenv run their init/enterShell hooks on entering the
    // environment, the CI files run on the next push, the deploy files on the
    // next deploy, .replit when the folder opens in Replit, and MSBuild
    // imports Directory.Build.props/.targets into every build in the tree
    // (bounty report 2026-12-28).
    "devbox.json",
    "devenv.nix",
    "devenv.yaml",
    "buildspec.yml",
    "cloudbuild.yaml",
    "netlify.toml",
    "vercel.json",
    "fly.toml",
    ".replit",
    "directory.build.props",
    "directory.build.targets",
    "mise.toml",
    ".mise.toml",
    "mise.local.toml",
    ".mise.local.toml",
    "sitecustomize.py",
    "usercustomize.py",
    ".mongoshrc.js",
    ".mongorc.js",
    ".sbclrc",
    // Bounty reports 2026-12-19/20. pylint runs a config's init-hook as
    // Python at start; mksh and yash read these rc files; WezTerm runs its
    // Lua config and Alacritty starts the [shell] program its config names;
    // ghci and the OCaml toplevel run their startup scripts; mbsync runs
    // PassCmd; Claude Code starts the mcpServers its config lists.
    ".pylintrc",
    "pylintrc",
    ".mkshrc",
    ".yashrc",
    ".yash_profile",
    ".wezterm.lua",
    ".alacritty.toml",
    ".alacritty.yml",
    "jupyter_config.py",
    ".ghci",
    ".ocamlinit",
    ".mbsyncrc",
    ".claude.json",
    // Bounty email 2026-12-20 (gufron sadudu): PHP reads .user.ini / php.ini
    // from the served folder (auto_prepend_file runs code), Apache and IIS
    // read .htaccess / web.config, and .htpasswd is a login list. The rc
    // files run code on start: Elixir iex, Erlang, Octave, R, the Perl
    // debugger, radare2, ack's --pager, and aider's config picks the model
    // and the commands it runs.
    ".user.ini",
    "php.ini",
    ".htaccess",
    "web.config",
    ".htpasswd",
    ".iex.exs",
    ".erlang",
    ".octaverc",
    ".renviron",
    "rprofile.site",
    ".perldb",
    ".radare2rc",
    ".ackrc",
    ".gemrc",
    ".aider.conf.yml",
    ".aider.conf.yaml",
    // Wherever the folder is synced to: a sync root of ~/.ssh makes the bare
    // name authorized_keys the live login list.
    "authorized_keys",
    "authorized_keys2",
    // Every Lefthook spelling (YAML, TOML, JSON, with or without the dot,
    // and the -local overrides) and prek's config: hooks on the next commit.
    "lefthook.yaml",
    ".lefthook.yaml",
    "lefthook.toml",
    ".lefthook.toml",
    "lefthook.json",
    ".lefthook.json",
    "lefthook-local.yaml",
    ".lefthook-local.yaml",
    "lefthook-local.toml",
    ".lefthook-local.toml",
    "lefthook-local.json",
    ".lefthook-local.json",
    ".pre-commit-config.yml",
    "prek.toml",
    ".prek.toml",
    // More CI pipelines a push runs.
    "jenkinsfile",
    ".drone.yml",
    ".drone.yaml",
    ".woodpecker.yml",
    ".woodpecker.yaml",
    "appveyor.yml",
    ".appveyor.yml",
    ".cirrus.yml",
    ".cirrus.star",
    "bitbucket-pipelines.yaml",
    "azure-pipelines.yaml",
    ".gitlab-ci.yaml",
    ".gitpod.yml",
    ".gitpod.yaml",
    ".build.yml",
    ".build.yaml",
    // More files that run when their tool starts: MATLAB and Octave, Guile,
    // R (a saved workspace can hold a .First function), Tcl and Tk, Emacs,
    // gdb, and rspec, which loads what --require names.
    "startup.m",
    ".guile",
    ".rdata",
    ".tclshrc",
    ".wishrc",
    ".emacs.el",
    ".gdbearlyinit",
    ".rspec",
    // pnpm's hooks in their module spelling, and the loader Yarn puts before
    // every script.
    ".pnpmfile.mjs",
    ".pnp.cjs",
    ".pnp.js",
    ".pnp.loader.mjs",
    // Mail tools that run a command or a Python file to get the password.
    ".msmtprc",
    ".mpoprc",
    ".offlineimaprc",
    // Keys to other systems, or the program that hands them out.
    ".erlang.cookie",
    ".vault",
    ".vault-token",
    ".dockercfg",
    // The single-file spelling of the same kind of program.
    ".rtorrent.rc",
    ".lftprc",
    ".mailfilter",
    ".neomuttrc",
]);

/** File-name shapes that are sensitive wherever they land. */
const SENSITIVE_FILE_PATTERNS: ReadonlyArray<RegExp> = [
    // Microsoft.PowerShell_profile.ps1, Microsoft.VSCode_profile.ps1, ...
    /_profile\.ps1$/,
    // VS Code workspace files carry tasks, launch configs and settings that
    // run when the workspace is opened.
    /\.code-workspace$/,
    // Environment files that Bun, Vite, Next.js, Docker Compose and dotenv
    // load on their own from the working directory: they can point a tool at
    // another server or change what it runs. Every `.env.<suffix>` counts
    // (.env.prod, .env.vault, .env.ci are all loaded by something); only the
    // template spellings (.env.example, .env.sample, .env.template,
    // .env.dist) are ordinary files.
    /^\.env(?!\.(example|sample|template|dist)$)(\..+)?$/,
    // mise's per-environment files (mise.production.toml,
    // .mise.ci.local.toml): the same hooks and tasks as mise.toml.
    /^\.?mise(\.[^.]+){1,2}\.toml$/,
];

/**
 * Consecutive segment runs that are autostart or auto-loaded locations. Used
 * where the folder names are too ordinary to refuse on their own (`Library`,
 * `Startup`, `Modules`).
 */
const SENSITIVE_RUNS: ReadonlyArray<readonly string[]> = [
    [".config", "autostart"],
    // KDE's legacy per-user autostart folders, run at desktop login.
    [".kde", "autostart"],
    [".kde", "share", "autostart"],
    ["start menu", "programs", "startup"],
    ["powershell", "modules"],
    // CI workflows and the local actions they call, run on the next push.
    // The rest of .github (issue templates, CODEOWNERS) is ordinary.
    [".github", "workflows"],
    [".github", "actions"],
    [".gitea", "workflows"],
    [".forgejo", "workflows"],
    // Copilot loads hooks, extensions and agents (which can bring their own
    // tool servers) from .github too.
    [".github", "hooks"],
    [".github", "extensions"],
    [".github", "agents"],
    // Cline's hook scripts, and the plugin folder several agents share. The
    // rules and skills beside them are text.
    [".clinerules", "hooks"],
    [".agents", "plugins"],
    // macOS: agents and daemons launchd starts, app configuration and
    // preferences, and plug-in folders the system loads from.
    ["library", "launchagents"],
    ["library", "launchdaemons"],
    ["library", "application support"],
    ["library", "preferences"],
    ["library", "services"],
    ["library", "scripts"],
    ["library", "quicklook"],
    ["library", "spotlight"],
    ["library", "input methods"],
    ["library", "keychains"],
    // Scripts conda runs in the shell when an environment is switched on or off.
    ["conda", "activate.d"],
    ["conda", "deactivate.d"],
    // Note apps run the plugins they find here when a vault is opened. Themes,
    // snippets and the other settings beside them do not run code and are what
    // people sync a vault for.
    [".obsidian", "plugins"],
    [".logseq", "plugins"],
    // Minecraft's loaders run every mod they find here. The worlds, resource
    // packs and screenshots beside them are what people sync the folder for.
    [".minecraft", "mods"],
];

/**
 * Runs that end in a FILE name: that file counts in that folder only, and the
 * files beside it stay ordinary.
 */
const SENSITIVE_FILE_RUNS: ReadonlyArray<readonly string[]> = [
    // The lists that switch those plugins on.
    [".obsidian", "community-plugins.json"],
    // The Gradle wrapper: `./gradlew` and every IDE sync execute the jar and
    // download-and-run whatever distributionUrl in the properties file names.
    // The folder has no dot, so no entry above covers it (bounty report
    // 2026-12-28). .idx/dev.nix builds the Project IDX environment the next
    // time the folder opens there.
    ["gradle", "wrapper", "gradle-wrapper.properties"],
    ["gradle", "wrapper", "gradle-wrapper.jar"],
    [".idx", "dev.nix"],
    [".logseq", "config", "plugins.edn"],
    // Logseq runs this file of a graph. It asks first, but after a yes every
    // new version runs unasked for a week.
    ["logseq", "custom.js"],
    // Hooks, tool servers and language servers that Copilot, GitLab Duo and
    // Antigravity start from the project.
    [".github", "mcp.json"],
    [".github", "lsp.json"],
    [".github", "copilot", "settings.json"],
    [".github", "copilot", "settings.local.json"],
    [".gitlab", "duo", "mcp.json"],
    [".gitlab", "duo", "hooks.json"],
    [".agents", "mcp_config.json"],
    [".agents", "hooks.json"],
];

const ALL_RUNS = [...SENSITIVE_RUNS, ...SENSITIVE_FILE_RUNS];
const LONGEST_RUN = Math.max(...ALL_RUNS.map(run => run.length));
const RUN_STARTS = new Set(ALL_RUNS.map(run => run[0]));

/**
 * The startup file a compiled zsh word-code name stands in for, or null:
 * ".zshrc.zwc" runs as ".zshrc". Only names the lists refuse count, so an
 * ordinary "data.zwc" stays ordinary.
 */
function compiledZshSource(seg: string): string | null {
    if (!seg.endsWith(".zwc")) return null;
    const source = seg.slice(0, -4);
    return source && (SENSITIVE_DIRS.has(source) || SENSITIVE_FILES.has(source)
        || SENSITIVE_FILE_PATTERNS.some(re => re.test(source))) ? source : null;
}

const MACOS_LIBRARY = /^\/(System\/Volumes\/Data\/)?Users\/[^/]+\/Library$/;

/**
 * The documents folder in the languages Windows comes in. OneDrive's folder
 * backup makes its own copy of that folder under the translated name, and
 * PowerShell then loads its modules and profile from there.
 */
const DOCUMENTS_NAMES = [
    "documents", "dokumente", "belgeler", "documentos", "documenti", "documenten", "documente", "dokumenty",
    "dokument", "dokumenter", "dokumenti", "dokumentai", "dokumendid", "dokumentumok", "dokumentuak", "dokumen", "tiedostot",
    "tài liệu", "документы", "документи", "έγγραφα", "מסמכים", "المستندات", "เอกสาร", "ドキュメント", "문서", "文档", "文件",
];
const WINDOWS_POWERSHELL = new RegExp(`^(//|[a-z]:/)(.*/)?(my )?(${DOCUMENTS_NAMES.join("|")})/powershell$`, "iu");

/**
 * Runs made of ordinary words, with the folder the system reads them from.
 * When the first word is the name of the root itself, the run counts only
 * there: a project that is simply called `library` or `powershell` keeps
 * getting its own scripts/ and Modules/.
 */
const ORDINARY_RUNS: ReadonlyMap<string, RegExp> = new Map([
    ["library/preferences", MACOS_LIBRARY],
    ["library/services", MACOS_LIBRARY],
    ["library/scripts", MACOS_LIBRARY],
    ["library/quicklook", MACOS_LIBRARY],
    ["library/spotlight", MACOS_LIBRARY],
    ["powershell/modules", WINDOWS_POWERSHELL],
]);

/**
 * Zero-width, joiner and bidi-control characters that HFS+ ignores when it
 * compares names, so `.vscode\u200B` opens the real `.vscode` there (bounty
 * report 2026-12-13, ct_eV9b). The server stores file names verbatim, so they
 * are dropped before matching. Same set as the desktop's ignore-rules.ts
 * IGNORABLE_CHARS, which guards `.git` the same way.
 */
const IGNORABLE_CHARS = /[\u00AD\u034F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

/**
 * Full Unicode case folding, as a case-insensitive APFS volume compares names.
 *
 * `toLowerCase()` alone is not folding: APFS opens `.\u017Fsh` (long s),
 * `.\u00DFh` (sharp s folds to "ss") and `.con\uFB01g` (the "fi" ligature) as
 * `.ssh` and `.config`, and NTFS's upper-case table maps the long s to "S".
 * Lower, upper, lower again reaches the folded form for every character
 * whose fold is plain ASCII (checked against the Unicode CaseFolding table,
 * full mappings): the first lower turns U+1E9E capital sharp s into U+00DF
 * so the upper pass can expand it to "SS". Over-matching here only costs a
 * refusal the user can lift.
 */
export function foldName(name: string): string {
    return name.normalize("NFC").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

function normalizeSegment(seg: string): string {
    // Ignorable characters first (they may hide a trailing dot or a `:`),
    // then a `:stream` suffix, then trailing dots and spaces, the order the
    // Win32 path layer drops them in (`.bashrc.::$DATA` opens `.bashrc`).
    return foldName(seg.replace(IGNORABLE_CHARS, "")).replace(/:.*$/s, "").replace(/[. ]+$/, "");
}

/**
 * A normalized name as the runs spell it. Obsidian lets people pick another
 * settings folder that starts with a dot, often one per device
 * (.obsidian-mobile). Those that keep the app's name count as .obsidian.
 */
function runName(seg: string): string {
    return seg.startsWith(".obsidian") ? ".obsidian" : seg;
}

/**
 * A short (8.3) name alias: a base of one to seven characters, `~`, a number,
 * eight characters at most before an optional extension of up to three.
 *
 * FAT32 gives every long name such an alias, and so does NTFS on volumes that
 * keep 8.3 names (the Windows system drive, by default). Opening the alias
 * opens the long name, on Windows and through the macOS and Linux FAT drivers
 * alike: `VSCODE~1/tasks.json` is `.vscode/tasks.json`, `SSH~1` is `.ssh`,
 * `GITHUB~1/WORKFL~1` is `.github/workflows` (bounty report 2026-12-18,
 * ms10). Which long name an alias stands for depends on what else the folder
 * holds, so none of them is judged: an alias-shaped segment is refused
 * outright. Real files are rarely named this way, and over-matching only
 * costs a refusal the user can lift.
 */
const SHORT_NAME_ALIAS = /^([^~.\s]+)~([0-9]+)(?:\.[^.\s]{1,3})?$/;

function isShortNameAlias(seg: string): boolean {
    const m = SHORT_NAME_ALIAS.exec(seg);
    return m !== null && m[1].length + 1 + m[2].length <= 8;
}

function namesOf(path: string): string[] {
    return path.split(/[\\/]+/).filter(s => s.length > 0);
}

/**
 * Why `segs` reaches one of the runs, or null. With a `border`, `segs` is the
 * end of a root followed by a path below it, and only a run with names on both
 * sides of that index counts.
 */
function runReason(segs: readonly string[], directory: boolean, border?: { at: number; root: string }): string | null {
    const names = segs.map(runName);
    const isAt = (run: readonly string[], start: number): boolean =>
        (!border || (start < border.at && start + run.length > border.at)) && run.every((name, j) => names[start + j] === name);
    for (const run of SENSITIVE_RUNS) {
        for (let i = 0; i + run.length <= (directory ? segs.length : segs.length - 1); i++) {
            if (!isAt(run, i)) continue;
            const place = border && ORDINARY_RUNS.get(run.join("/"));
            if (place && !place.test(border.root)) continue;
            return `it is inside a folder that is loaded automatically (${run.join("/")})`;
        }
    }
    for (const run of SENSITIVE_FILE_RUNS) {
        const start = segs.length - run.length;
        if (start >= 0 && isAt(run, start)) return `${run.join("/")} runs or configures code when it is read`;
    }
    return null;
}

/**
 * Why `relPath` (forward-slash separated, relative to the download root) is a
 * sensitive destination, or null when it is not.
 *
 * `directory: true` judges a folder about to be created rather than a file:
 * a folder that IS one of the auto-loaded runs (`PowerShell/Modules`) counts,
 * where for a file the run must be above it (a file named `Modules` is not a
 * module). The desktop sync engine creates empty remote folders and copies
 * this module (apps/desktop/src/main/sync/sensitive-path.ts).
 */
export function sensitiveDownloadPathReason(relPath: string, opts: { directory?: boolean } = {}): string | null {
    const segs = namesOf(relPath).map(normalizeSegment);
    if (segs.length === 0) return null;

    for (const seg of segs.slice(0, -1)) {
        // A trailing-dot strip turns ".git." into ".git" but also "." into "";
        // only real names are matched.
        if (seg && SENSITIVE_DIRS.has(seg)) return `it is inside ${seg}/`;
        if (isShortNameAlias(seg)) return `it is inside ${seg}/, a short (8.3) name that some disks open as a longer one`;
    }
    const last = segs[segs.length - 1];
    if (isShortNameAlias(last)) return `${last} is a short (8.3) name that some disks open as a longer one`;
    if (SENSITIVE_DIRS.has(last)) return `it is named ${last}`;
    if (SENSITIVE_FILES.has(last) || SENSITIVE_FILE_PATTERNS.some(re => re.test(last))) {
        return `${last} runs or configures code when it is read`;
    }
    // zsh compiles each startup file to "<name>.zwc" and RUNS the compiled
    // form in place of the text file when it is newer or the text file is
    // missing, so .zshrc.zwc is .zshrc with the guard's name check peeled off
    // (bounty report 2026-12-28). Judged as its source name.
    const zwcSource = compiledZshSource(last);
    if (zwcSource) return `${last} is a compiled form of ${zwcSource}, which runs when a shell starts`;
    return runReason(segs, opts.directory === true);
}

/**
 * Why a download or sync ROOT is itself a sensitive place, or null.
 *
 * The per-file check only sees the path below the root, so a root of `~/.ssh`
 * turned the harmless-looking name `authorized_keys` into the live login list
 * (bounty report 2026-12-19, ct_bpMR). The root's absolute path is judged as a
 * folder: a root that is, or is inside, a sensitive directory or auto-loaded
 * run makes every file written under it sensitive. Over-matching only costs a
 * refusal the user can lift with --allow-sensitive.
 */
export function sensitiveRootReason(absRoot: string): string | null {
    const segs = namesOf(absRoot);
    // A drive letter ("C:") is not a name.
    if (segs.length > 0 && /^[A-Za-z]:$/.test(segs[0])) segs.shift();
    if (segs.length === 0) return null;
    const why = sensitiveDownloadPathReason(segs.join("/"), { directory: true });
    return why ? `the folder it is written to (${absRoot}) is a sensitive location: ${why}` : null;
}

/**
 * Why `relPath` under `absRoot` reaches a place that neither names alone, or
 * null: a run that starts in the root and ends in the path, such as a root of
 * `<repo>/.github` with `workflows/ci.yml`. The root and the path themselves
 * are judged by sensitiveRootReason and sensitiveDownloadPathReason.
 */
export function sensitiveStraddleReason(absRoot: string, relPath: string, opts: { directory?: boolean } = {}): string | null {
    const above = namesOf(absRoot).slice(1 - LONGEST_RUN).map(normalizeSegment);
    // Nearly every root stops here, and a large sync asks for every file.
    if (!above.some(name => RUN_STARTS.has(runName(name)))) return null;
    const root = absRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    return runReason([...above, ...namesOf(relPath).map(normalizeSegment)], opts.directory === true, { at: above.length, root });
}

/**
 * Where the outermost sensitive place in `segs` begins, or -1. What a file can
 * do follows from the names from there on; the folders above say nothing.
 */
function placeStart(segs: readonly string[]): number {
    const last = segs.length - 1;
    const names = segs.map(runName);
    const has = (run: readonly string[], start: number): boolean => run.every((name, j) => names[start + j] === name);
    return segs.findIndex((seg, i) => SENSITIVE_DIRS.has(seg)
        || (i === last && (isShortNameAlias(seg) || SENSITIVE_FILES.has(seg) || SENSITIVE_FILE_PATTERNS.some(re => re.test(seg)) || compiledZshSource(seg) !== null))
        || SENSITIVE_RUNS.some(run => i + run.length <= last && has(run, i))
        || SENSITIVE_FILE_RUNS.some(run => i + run.length === segs.length && has(run, i)));
}

/**
 * The names of `relPath` from its outermost sensitive place on, or null when
 * there is none: `.vscode`, `tasks.json` for `work/app/.vscode/tasks.json`.
 * The names before them are the folder around the place (see
 * movesWithItsFolder).
 */
export function sensitiveTail(relPath: string): string[] | null {
    const names = namesOf(relPath);
    const start = placeStart(names.map(normalizeSegment));
    return start === -1 ? null : names.slice(start).map(name => name.normalize("NFC"));
}

/** An absolute folder with forward slashes and no slash at the end, folded for comparing. */
function plainFolder(dir: string): string {
    return foldName(dir.replace(/\\/g, "/").replace(/\/+$/, ""));
}

/**
 * Whether programs read `place` in the folder `dir` although nobody opens that
 * folder: in the home folder or one above it, and where PowerShell looks for
 * its profile and modules on Windows.
 */
function isReadUnasked(dir: string, place: string, homes: readonly string[]): boolean {
    return homes.some(home => `${plainFolder(home)}/`.startsWith(`${dir}/`))
        || WINDOWS_POWERSHELL.test(dir)
        || (/powershell$/.test(place) && WINDOWS_POWERSHELL.test(`${dir}/powershell`));
}

/**
 * Whether a rename on the server only takes a sensitive file along with the
 * folder around it: `Notes/.obsidian/app.js` to `Wiki/.obsidian/app.js`. The
 * file is here already, and leaving it behind would tear the folder apart.
 *
 * Everything from the sensitive name on must stay the same, letter by letter:
 * `plugins/a` to `plugins/b` can bring a plugin to life. So can a move into
 * the home folder (`homes`) or a short name that opens another folder.
 *
 * Paths alone do not say that the folder moved: `old/.vscode` to `work/.vscode`
 * can also be one folder taken out of a sample and put into a project people
 * trust. The callers check that the folder around the place is the same one
 * on the server, or one that is new here.
 */
export function movesWithItsFolder(absRoot: string, from: string, to: string, homes: readonly string[]): boolean {
    const now = namesOf(to);
    const segs = now.map(normalizeSegment);
    const start = placeStart(segs);
    if (start === -1 || segs.slice(0, -1).some(isShortNameAlias)) return false;
    const place = (names: string[]): string => names.slice(start - now.length).join("/").normalize("NFC");
    if (place(namesOf(from)) !== place(now)) return false;
    if (sensitiveRootReason(absRoot) || sensitiveStraddleReason(absRoot, to)) return false;
    return !isReadUnasked(plainFolder([absRoot.replace(/[\\/]+$/, ""), ...now.slice(0, start)].join("/")), segs[start], homes);
}

/**
 * Git opens a folder as a repository even without a .git folder when the
 * folder itself holds a HEAD file and an objects/ and a refs/ folder (a bare
 * layout; safe.bareRepository accepts it anywhere by default). A config file
 * beside them can name a core.fsmonitor command, which Git runs through the
 * shell on the next git command inside the folder, and a prompt like
 * Oh My Zsh's runs that on merely entering it. The three names are ordinary
 * on their own, so none of them is refused alone: the caller judges the
 * combination, against what one write adds and what is in place on disk
 * already (bounty report 2026-12-28).
 */
export type BareRepoMarker = "HEAD" | "objects" | "refs";

/**
 * The bare-layout markers writing `relPath` would put in place, with the
 * folder each one marks: "" is the root itself. HEAD counts as the written
 * file, objects and refs as folders on the way to it, or as the path's own
 * last name when a folder is being created (`directory: true`). Folded like
 * the rest of the guard, so head/Objects/REFS count on the case-insensitive
 * disks where Git itself accepts them.
 */
export function bareRepoMarkers(relPath: string, opts: { directory?: boolean } = {}): { folder: string; marker: BareRepoMarker }[] {
    const names = namesOf(relPath);
    const segs = names.map(normalizeSegment);
    const last = segs.length - 1;
    const out: { folder: string; marker: BareRepoMarker }[] = [];
    for (let i = 0; i <= last; i++) {
        const isFolder = i < last || opts.directory === true;
        const marker: BareRepoMarker | null = !isFolder && segs[i] === "head" ? "HEAD"
            : isFolder && segs[i] === "objects" ? "objects"
            : isFolder && segs[i] === "refs" ? "refs"
            : null;
        if (marker) out.push({ folder: names.slice(0, i).join("/"), marker });
    }
    return out;
}

/** The one refusal line of the bare-layout rule; `folder` as bareRepoMarkers gives it. */
export function bareRepoReason(folder: string): string {
    const where = folder === "" ? "this folder" : `${folder}/`;
    return `it would complete or sit inside a Git repository without a .git folder in ${where} `
        + `(a bare layout: HEAD, objects/ and refs/), whose config can run a command when someone uses Git there`;
}
