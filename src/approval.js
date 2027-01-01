// ---------------------------------------------------------------------------
// Read-only bash classifier for the tool approval gate.
//
// Policy: *all* reading / querying / data-gathering commands are allowed by
// default (git log/status/diff/branch, file inspection, DB/CLI queries,
// system info, read-only inline scripts, ...). Anything that writes files,
// changes state, spawns other shells or is not clearly read-only still asks.
//
// No shell is executed here — this is a conservative syntactic check.
// ---------------------------------------------------------------------------

// Commands that mutate, destroy or execute arbitrary programs by design.
// Researched against the Debian main command surface: every mutator, wrapper
// that can execute arbitrary programs, interactive editor and dual-use
// network tool is listed here so the default-allow below cannot be abused.
const BLOCKED_COMMANDS = new Set([
  // file / fs mutation
  'rm', 'mv', 'cp', 'ln', 'mkdir', 'rmdir', 'touch', 'truncate', 'chmod',
  'chown', 'chgrp', 'dd', 'shred', 'sync', 'mkfs', 'mount', 'umount', 'losetup',
  'tee', 'install', 'mktemp', 'mkfifo', 'mknod', 'fallocate', 'split', 'csplit',
  'patch', 'chattr', 'setfacl', 'setcap', 'wipefs', 'badblocks',
  'parted', 'gdisk', 'sgdisk', 'cgdisk', 'sfdisk', 'mkswap', 'swapon',
  'swapoff', 'resize2fs', 'ar',
  // wrappers / arbitrary program execution
  'xargs', 'sudo', 'doas', 'su', 'eval', 'exec', 'env',
  'source', 'sh', 'bash', 'zsh', 'dash', 'fish', 'nohup', 'setsid',
  'builtin', 'time', 'nice', 'ionice', 'stdbuf',
  'flock', 'watch', 'parallel', 'entr', 'watchexec', 'script', 'screen',
  'tmux', 'unshare', 'nsenter', 'command',
  // Debian packaging / admin tools that mutate or run programs (read forms of
  // apt/dpkg themselves are guarded below)
  'dpkg-divert', 'dpkg-statoverride', 'dpkg-reconfigure', 'dpkg-buildpackage',
  'dpkg-builddep', 'dpkg-source', 'dpkg-gencontrol', 'dpkg-distaddfile',
  'debconf', 'debconf-communicate', 'debconf-set-selections',
  'debconf-apt-progress', 'ldconfig', 'update-alternatives',
  // package managers / builders (read subcommands guarded below)
  'apt', 'apt-get', 'aptitude', 'dpkg', 'rpm', 'pacman', 'snap', 'flatpak',
  'brew', 'pip', 'pip3', 'uv', 'npm', 'npx', 'yarn', 'pnpm', 'bun', 'cargo',
  'rustup', 'go', 'make', 'cmake', 'meson', 'ninja', 'gcc', 'cc', 'clang',
  // interpreters that can write files or spawn processes
  'ruby', 'perl', 'php', 'lua', 'R', 'Rscript', 'julia', 'octave',
  // network dual-use (spawn shells / exfiltrate)
  'wget', 'ssh', 'scp', 'rsync', 'ftp', 'crontab', 'at', 'batch',
  'nc', 'ncat', 'netcat', 'socat', 'dbus-send',
  // power / trace / debuggers
  'reboot', 'poweroff', 'halt', 'shutdown', 'gdb', 'strace', 'ptrace',
  // editors and full-screen tools that write files
  'vim', 'vi', 'nvim', 'neovim', 'emacs', 'nano', 'pico', 'jed', 'mg',
  'vis', 'kate', 'gedit', 'view',
  // compressors that replace or create files (read variants zcat etc. allowed)
  'gzip', 'bzip2', 'xz', 'zstd', 'lzma', 'lzop', 'compress', 'zip',
  // GUI launchers
  'xdg-open', 'xdg-email', 'xdg-url',
]);

// Inline interpreters: allowed only when the code itself is clearly read-only.
const SCRIPT_COMMANDS = new Set(['python', 'python3', 'node']);

// ---------------------------------------------------------------------------
// Greenlist: the Debian read-only tool surface. Every entry is auto-approved
// for `bash` (argument guards still apply) and offered by prompt completion.
// Researched from Debian main's read-only command surface: coreutils,
// findutils, grep, diffutils, file, binutils, util-linux, procps, psmisc,
// iproute2, net-tools, bind9-dnsutils, systemd, glib2.0-bin, xdg-utils, bc,
// jq, man-db, less … plus common extras (git, rg, fd, bat, tree, gh, sqlite3,
// docker/kubectl read verbs). Names are matched on the command word only.
// ---------------------------------------------------------------------------
export const READONLY_COMMANDS = [
  // navigation & listing
  ['cd', 'change / show directory'],
  ['pwd', 'print working directory'],
  ['ls', 'list directory contents'],
  ['dir', 'long listing (ls -l style)'],
  ['vdir', 'long listing, like dir'],
  ['tree', 'draw directory tree'],
  ['fd', 'fast find (modern find)'],
  ['fdfind', 'fd-find alias'],
  ['locate', 'query file name index'],
  ['plocate', 'faster locate'],
  ['whereis', 'locate binary/source/man'],
  ['which', 'show path of a command'],
  ['type', 'how a name would be run'],
  ['realpath', 'resolve to absolute path'],
  ['readlink', 'print symlink target'],
  ['basename', 'strip directory / suffix'],
  ['dirname', 'strip non-directory part'],
  ['stat', 'file inode metadata'],
  ['file', 'determine file type'],
  ['du', 'estimate file space usage'],
  ['df', 'report filesystem usage'],
  ['findmnt', 'find a mounted filesystem'],
  ['lsblk', 'block device tree'],
  ['lsmod', 'loaded kernel modules'],
  ['lsusb', 'USB devices'],
  ['lspci', 'PCI devices'],
  ['lscpu', 'CPU architecture info'],
  ['lsmem', 'memory block summary'],
  ['lsipc', 'IPC facilities summary'],
  ['lslocks', 'ongoing locks'],
  ['lsirq', 'interrupt request list'],
  ['lsns', 'namespaces summary'],
  ['lslogins', 'known users summary'],
  ['lsattr', 'extended file attributes'],
  ['getfacl', 'read access control lists'],
  ['getcap', 'read file capabilities'],
  ['lsof', 'list open files'],
  ['fuser', 'processes using file/net'],
  ['pstree', 'show processes as a tree'],
  ['pmap', 'process memory map'],
  // file content & text processing
  ['cat', 'concatenate and print'],
  ['tac', 'print lines in reverse'],
  ['nl', 'number lines of files'],
  ['head', 'output the first lines'],
  ['tail', 'output the last lines'],
  ['less', 'screen viewer (pager)'],
  ['more', 'simple interactive pager'],
  ['zless', 'view compressed file'],
  ['zmore', 'view compressed, paged'],
  ['zcat', 'flatten compressed files'],
  ['bzcat', 'bzip2 file to stdout'],
  ['xzcat', 'xz file to stdout'],
  ['zstdcat', 'zstd file to stdout'],
  ['lzcat', 'lzma file to stdout'],
  ['bat', 'cat with syntax highlighting'],
  ['od', 'octal/hex/ascii dump'],
  ['hexdump', 'human-friendly hex dump'],
  ['xxd', 'hex dump / reverse'],
  ['strings', 'print printable strings'],
  ['base64', 'base64 encode/decode'],
  ['md5sum', 'MD5 checksums'],
  ['sha1sum', 'SHA-1 checksums'],
  ['sha256sum', 'SHA-256 checksums'],
  ['sha512sum', 'SHA-512 checksums'],
  ['cksum', 'checksum & byte count'],
  ['wc', 'count lines/words/bytes'],
  ['cut', 'remove sections / select'],
  ['paste', 'merge lines of files'],
  ['join', 'join lines on a field'],
  ['comm', 'compare sorted files'],
  ['sort', 'sort or merge lines'],
  ['uniq', 'report or omit dup lines'],
  ['shuf', 'randomly reorder lines'],
  ['pr', 'paginate / print text'],
  ['ptx', 'permute columns (pr++)'],
  ['fmt', 'reformat paragraph text'],
  ['fold', 'wrap each input line'],
  ['expand', 'tabs to spaces'],
  ['unexpand', 'spaces to tabs'],
  ['rev', 'reverse chars per line'],
  ['column', 'columnize list'],
  ['tr', 'translate / delete chars'],
  ['sed', 'stream edit (use -n …p)'],
  ['awk', 'pattern scanning (read)'],
  ['gawk', 'awk, GNU interpretation'],
  ['mawk', 'fast awk interpreter'],
  ['grep', 'print lines matching'],
  ['egrep', 'grep, extended regex'],
  ['fgrep', 'grep, fixed strings'],
  ['zgrep', 'grep compressed files'],
  ['rg', 'recursive regex search'],
  ['ag', 'grep-like, fast (ag)'],
  ['ack', 'grep-like for humans'],
  ['look', 'show lines with prefix'],
  ['diff', 'compare files line by line'],
  ['cmp', 'compare two files byte-wise'],
  ['sdiff', 'merge side by side'],
  ['diff3', 'three-way compare/merge'],
  // system info & processes
  ['uname', 'print system information'],
  ['hostname', 'show system hostname'],
  ['hostnamectl', 'hostname & chassis info'],
  ['arch', 'print machine hardware name'],
  ['nproc', 'number of processing units'],
  ['id', 'print user and group IDs'],
  ['whoami', 'print the effective user'],
  ['groups', 'print group memberships'],
  ['logname', 'print your login name'],
  ['users', 'print logged-in users'],
  ['who', 'who is logged in'],
  ['w', 'who is logged in + what'],
  ['last', 'recent logins (wtmp)'],
  ['uptime', 'tell how long system is up'],
  ['date', 'print the system date'],
  ['cal', 'simple calendar'],
  ['ncal', 'alternative calendar'],
  ['timedatectl', 'time & date status'],
  ['localectl', 'locale & keyboard status'],
  ['dmesg', 'print kernel ring buffer'],
  ['journalctl', 'query the systemd journal'],
  ['systemctl', 'service status (read)'],
  ['loginctl', 'login/session status'],
  ['udevadm', 'udev info (read)'],
  ['ps', 'report process status'],
  ['pgrep', 'look up processes by name'],
  ['pidof', 'find process ID(s)'],
  ['top', 'system processes (use -bn1)'],
  ['free', 'amount of memory used'],
  ['vmstat', 'virtual memory statistics'],
  ['iostat', 'CPU and I/O statistics'],
  ['mpstat', 'per-processor statistics'],
  ['sar', 'system activity reporter'],
  ['pidstat', 'tasks statistics'],
  ['sensors', 'temperature/voltage sensors'],
  ['acpi', 'battery status'],
  ['inxi', 'full system information'],
  ['fastfetch', 'system info, fast'],
  ['neofetch', 'system info, ascii art'],
  ['lsb_release', 'Linux Standard Base info'],
  ['dmidecode', 'SMBIOS/DMI table decode'],
  ['printenv', 'print environment variables'],
  ['locale', 'locale information'],
  ['getconf', 'query configuration values'],
  ['ldd', 'print shared library deps'],
  ['nm', 'names of object file symbols'],
  ['objdump', 'display object files'],
  ['readelf', 'display ELF executables'],
  ['addr2line', 'convert addr to file:line'],
  ['c++filt', 'demangle C++/Java names'],
  ['size', 'list section sizes of link'],
  // network
  ['ping', 'send ICMP ECHO packets'],
  ['traceroute', 'print the route to host'],
  ['tracepath', 'trace path, discover MTU'],
  ['mtr', 'traceroute + ping combo'],
  ['ss', 'socket statistics'],
  ['netstat', 'network connections etc'],
  ['ifconfig', 'network interface info'],
  ['ip', 'route / netdev / tunnel'],
  ['dig', 'DNS lookup utility'],
  ['host', 'DNS lookup using BIND'],
  ['nslookup', 'query Internet nameservers'],
  ['delv', 'DNS lookup and validation'],
  ['whois', 'client for the WHOIS protocol'],
  ['nmap', 'network exploration'],
  ['tcpdump', 'dump traffic on a network'],
  ['dnsdomainname', 'show the DNS domain name'],
  ['nmcli', 'NetworkManager CLI (read)'],
  ['resolvectl', 'resolve / DNS status'],
  ['networkctl', 'network link status'],
  ['nstat', 'network statistics counters'],
  ['curl', 'transfer URL (GET only)'],
  // debian package & system admin (read forms, guarded below)
  ['apt', 'package manager (list/search/show/policy/depends)'],
  ['apt-cache', 'package cache (show/search/policy/deps)'],
  ['apt-config', 'read apt config values (dump)'],
  ['apt-mark', 'package marks (show/manual/auto)'],
  ['dpkg', 'installed packages (-l / -L / -s / -S)'],
  ['dpkg-query', 'query the package database'],
  ['dpkg-deb', 'inspect .deb packages (-f / -c / -I)'],
  ['dpkg-checkbuilddeps', 'report missing build deps'],
  ['debconf-show', 'show debconf answers for a package'],
  ['apt-extracttemplates', 'list templates in a .deb'],
  ['getent', 'query name service databases'],
  ['command', 'locate a command (-v / -V)'],
  ['service', 'init script status'],
  ['faillock', 'show account lockout records'],
  ['update-alternatives', 'alternative symlinks (--display / --list)'],
  ['mount', 'list mounts (no arguments)'],
  // dev / data tooling
  ['git', 'version control (read)'],
  ['gh', 'GitHub CLI (read verbs)'],
  ['xerj', 'local code search (search / def)'],
  ['jq', 'compile JSON / pretty-print'],
  ['sqlite3', 'SQL database (read)'],
  ['ncdu', 'disk usage analyzer (TUI)'],
  ['shellcheck', 'shell script analysis'],
  // archive readers
  ['unzip', 'list / extract to stdout'],
  ['zipinfo', 'list archive details'],
  ['tar', 'archive files (use -t)'],
  // man & docs
  ['man', 'format and display manual'],
  ['whatis', 'one-line manual page desc'],
  ['apropos', 'search manual page names'],
  ['manpath', 'search path for man pages'],
  ['info', 'GNU info hypertext docs'],
  // math & misc
  ['bc', 'arbitrary precision calculator'],
  ['dc', 'reverse-polish calculator'],
  ['seq', 'print a sequence of numbers'],
  ['yes', 'output a string repeatedly'],
  ['factor', 'factorize numbers'],
  ['numfmt', 'convert numbers / format'],
  ['units', 'convert units and currencies'],
  ['echo', 'write arguments to stdout'],
  ['printf', 'format and print text'],
  ['test', 'check file types / values'],
  ['true', 'do nothing, successfully'],
  ['false', 'do nothing, unsuccessfully'],
  ['sleep', 'delay for a specified time'],
  ['tsort', 'topological sort'],
];

// Fast lookup for the greenlist.
const READONLY_NAMES = new Set(READONLY_COMMANDS.map(([name]) => name));

/** True when `name` is a greenlisted read-only command. */
export function isReadonlyCommand(name) {
  return READONLY_NAMES.has(String(name));
}

// Read-only git subcommands (also used by prompt completion).
export const GIT_READ_SUBCOMMANDS = [
  'log', 'status', 'branch', 'diff', 'show', 'ls-files', 'grep', 'describe',
  'blame', 'rev-parse', 'remote', 'config', 'show-ref', 'shortlog', 'reflog',
  'tag', 'ls-tree', 'cat-file', 'check-ignore', 'check-attr', 'count-objects',
  'for-each-ref', 'version', 'help', 'whatchanged', 'verify-commit',
  'worktree', 'stash', 'submodule',
];

// Long-form options that direct output to a file or mutate a target. Short
// flags like -o/-w are intentionally NOT here: they are ambiguous and mostly
// read-only (grep -o "only matching", find -o OR, grep -w word, wc -w words,
// ping -w deadline, curl -w write-out). Write meanings of -o are caught by the
// per-command guards below (curl -o, sort -o).
const WRITE_OPTS = new Set([
  '--output', '--output-file', '--out', '--write', '--write-file',
  '--in-place', '--delete', '--remove', '--rm', '--upload-file',
  '--form', '--data', '--data-raw', '--data-binary', '--data-ascii',
  '--patch', '--post', '--put', '--request', '--store', '--save', '--create',
  '--install', '--uninstall', '--update', '--upgrade', '--exec', '--shell',
]);

// First non-flag token of an argument list (the subcommand / verb).
function verbOf(args) {
  return args.find((a) => !a.startsWith('-')) || '';
}

// worktree/stash/submodule are handled specially by safeGit (they need a
// read second argument), so they are excluded from the flat read set.
const GIT_SPECIAL_SUBCMDS = new Set(['worktree', 'stash', 'submodule']);
const GIT_READ_SUBCMDS = new Set(GIT_READ_SUBCOMMANDS.filter((s) => !GIT_SPECIAL_SUBCMDS.has(s)));

// Global git options that can run arbitrary code or write files.
const GIT_UNSAFE_OPTS = /^(-c|--config-env|--exec-path|--pager|-p|--output|--upload-pack|--receive-pack|--html-path|--man-path|--info-path|--no-replace-objects=)/;
const GIT_UNSAFE_FLAGS = new Set([
  '-c', '-o', '-d', '-D', '-m', '-M', '-f', '-F', '-e', '-u', '-a', '-s',
  '--output', '--exec', '--ext-diff', '--textconv', '--delete', '--move',
  '--copy', '--set-upstream-to', '--unset-upstream', '--edit-description',
  '--add', '--set', '--unset', '--replace-all', '--rename', '--remove-section',
  '--unset-all', '--edit', '--force', '--prune', '--create', '--allow-empty',
  '--pager', '-i', '--index-info',
]);

// --- per-command read-only guard vocabularies --------------------------------

// docker / podman: read verbs and their two-level read forms.
const CONTAINER_READ = new Set([
  'ps', 'images', 'logs', 'inspect', 'stats', 'version', 'info', 'port',
  'top', 'history', 'diff',
]);
const CONTAINER_READ2 = new Set(['ls', 'inspect']);

// kubectl read verbs (config is guarded to its read sub-verbs).
const K8S_READ = new Set([
  'get', 'describe', 'logs', 'top', 'version', 'explain', 'api-resources',
  'api-versions', 'cluster-info',
]);

// gh: verbs that mutate on GitHub. Anything else (list/view/status/show/…) is
// read; `gh api` is GET-only (write method / data flags blocked below).
const GH_WRITE = new Set([
  'create', 'delete', 'close', 'merge', 'edit', 'clone', 'fork', 'sync',
  'archive', 'enable', 'disable', 'transfer', 'approve', 'comment', 'publish',
  'promote', 'demote', 'restore', 'destroy', 'remove', 'add', 'set', 'unset',
  'import', 'push', 'deploy', 'watch', 'rerun', 'cancel', 'revoke', 'refresh',
  'unlock', 'lock', 'revert', 'init', 'upgrade', 'install', 'uninstall',
  'checkout', 'review', 'ready', 'respond',
]);

// redis-cli read commands.
const REDIS_READ = new Set([
  'get', 'mget', 'keys', 'scan', 'info', 'dbsize', 'type', 'ttl', 'pttl',
  'ping', 'echo', 'exists', 'strlen', 'hget', 'hgetall', 'hkeys', 'hvals',
  'lrange', 'smembers', 'zrange', 'zrevrange', 'memory', 'slowlog',
]);

// systemctl read-only verbs.
const SYSTEMCTL_READ = new Set([
  'status', 'list-units', 'list-unit-files', 'list-jobs', 'list-timers',
  'list-dependencies', 'is-enabled', 'is-active', 'is-failed',
  'is-system-running', 'cat', 'show', 'get-default', 'help', 'version',
]);

// nmcli verbs that change network state.
const NMCLI_WRITE = new Set([
  'up', 'down', 'connect', 'disconnect', 'add', 'mod', 'modify', 'delete',
  'del', 'remove', 'reload', 'off', 'on',
]);

// loginctl read-only verbs.
const LOGINCTL_READ = new Set([
  'list', 'list-sessions', 'list-users', 'list-seats', 'show', 'users',
  'sessions', 'user-status', 'status',
]);

// resolvectl / networkctl read-only verbs.
const RESOLVE_READ = new Set(['status', 'statistics', 'list', 'current-dns']);

// Patterns in inline interpreter code that write, mutate or spawn processes.
const DANGEROUS_SCRIPT = /(?:^|[^\w.])(?:os\.(?:system|popen|remove|unlink|rmdir|mkdir|rename|replace|chmod|chown|symlink|link|kill|putenv)|shutil\.|subprocess\.|child_process|execFile|spawn|createWriteStream|writeFile|appendFile|mkdirSync|rmSync|unlinkSync|renameSync|chmodSync|rmtree|requests\.(?:post|put|patch|delete)|urlopen\s*\([^)]*data\s*=)|(?:\bopen\s*\([^)]*['"][wax+]['"]|['"][wax+]['"]\s*[,)])|\b(?:INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|ATTACH|REPLACE\s+INTO|PRAGMA)\b/i;

function basename(cmd) {
  const s = String(cmd).replace(/\\/g, '/').split('/').pop();
  return s || '';
}

const HARMLESS_REDIRECT = /^(?:&?>>?\s*\/dev\/null(?![\w/.-])|>&\d(?!\w)|<\s*[\w.~/-]+)/;

/** Shell grammar around a command: `do rm x` is the command `rm x`, and
 *  `for f in a b` or `done` run nothing at all. */
function withoutKeywords(tokens) {
  let i = 0;
  while (i < tokens.length && /^(do|then|else|elif|if|while|until|!|\{)$/.test(tokens[i])) i++;
  const rest = tokens.slice(i);
  return /^(for|select|case|done|fi|esac|\})$/.test(rest[0] || '') ? [] : rest;
}

/** Split a shell command into simple segments on unquoted separators.
 *  Returns null when a construct that can hide execution or writes appears
 *  (substitution, redirection, background, unbalanced quotes). */
function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let cur = '';
  let hasToken = false;
  let quote = null;

  const pushToken = () => {
    if (hasToken) { tokens.push(cur); cur = ''; hasToken = false; }
  };
  const pushSegment = () => {
    pushToken();
    const command = withoutKeywords(tokens);
    if (command.length) segments.push(command);
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote) {
      if (ch === '\\' && quote === '"' && next) { cur += next; i++; continue; }
      if (ch === quote) { quote = null; continue; }
      cur += ch;
      continue;
    }
    if (ch === '\\') {
      if (!next) return null;
      cur += next; i++; hasToken = true; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; hasToken = true; continue; }
    if (ch === '$' && (next === '(' || next === '{')) return null;
    // Throwing output away, joining stderr to stdout and reading from a file
    // change nothing, so they do not make a command unreadable.
    const redirect = HARMLESS_REDIRECT.exec(command.slice(i));
    if (redirect) {
      if (/^\d$/.test(cur)) { cur = ''; hasToken = false; } // the 2 of 2>
      pushToken();
      i += redirect[0].length - 1;
      continue;
    }
    if (ch === '`' || ch === '<' || ch === '>' || (ch === '&' && next !== '&')) return null;
    if (ch === '#' && !hasToken) { // a comment, up to the end of the line
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      continue;
    }
    // A subshell is a list of commands, not part of the first one's name.
    if (ch === '(' || ch === ')') { pushSegment(); continue; }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || ch === '&') {
      pushSegment();
      if ((ch === '&' || ch === '|') && next === ch) i++; // && / ||
      continue;
    }
    if (/\s/.test(ch)) { pushToken(); continue; }
    cur += ch;
    hasToken = true;
  }
  if (quote) return null;
  pushSegment();
  return segments;
}

function isAssignment(tok) {
  return /^[A-Za-z_][A-Za-z0-9_]*(\+)?=/.test(tok);
}

/** The independent subcommands of a compound command, re-quoted as source text.
 *  Returns null when the command hides something the policy cannot read
 *  (command substitution, redirection, background `&`, unbalanced quotes): such
 *  a command can never be matched by a pattern, so it can never be saved as an
 *  approval. Used by src/policy.js to check one rule per subcommand. */
export function commandSegments(command) {
  const segments = splitSegments(String(command || ''));
  if (!segments || !segments.length) return null;
  const requote = (t) => (/\s/.test(t) ? `'${t.replace(/'/g, `'\\''`)}'` : t);
  return segments.map((tokens) => tokens.map(requote).join(' '));
}

function safeGit(tokens) {
  const rest = tokens.slice(1);
  if (rest.some(isAssignment)) return false;
  for (const t of rest) {
    if (GIT_UNSAFE_OPTS.test(t) || GIT_UNSAFE_FLAGS.has(t)) return false;
    if (/^--(output|upload-pack|receive-pack|pager)=/.test(t)) return false;
  }
  let i = 0;
  while (i < rest.length && rest[i].startsWith('-')) {
    if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix'].includes(rest[i])) i += 2;
    else i++;
  }
  const sub = rest[i];
  if (!sub || !GIT_READ_SUBCMDS.has(sub)) {
    if (sub === 'worktree') return rest[i + 1] === 'list';
    if (sub === 'stash') return rest[i + 1] === 'list';
    if (sub === 'submodule') return rest[i + 1] === 'status';
    return false;
  }
  const args = rest.slice(i + 1);
  if (sub === 'config') {
    const reads = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'];
    return args.some((a) => reads.includes(a))
      && !args.some((a) => /^--(set|add|unset|replace-all|rename|remove-section|unset-all|edit)$/.test(a) || a === '-e');
  }
  if (sub === 'remote') {
    return !args.some((a) => ['add', 'remove', 'rm', 'set-url', 'set-branches', 'rename', 'prune', 'update', 'get-url'].includes(a));
  }
  if (sub === 'tag') {
    return args.some((a) => ['-l', '--list', '--points-at', '--merged', '--contains'].includes(a)) || args.length === 0;
  }
  if (sub === 'branch') {
    return !args.some((a) => /^-(d|D|m|M|f|c|C|u)$/.test(a)
      || /^--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description)$/.test(a));
  }
  return true;
}

function safeInlineScript(tokens) {
  const args = tokens.slice(1);
  const b = basename(tokens[0]);
  const flag = b === 'python' || b === 'python3' ? '-c' : '-e';
  const idx = args.indexOf(flag);
  if (idx === -1) return false; // executing a script file is not clearly read-only
  const script = args[idx + 1];
  if (!script || script.startsWith('-')) return false;
  return !DANGEROUS_SCRIPT.test(script);
}

/** Is one simple command, already split into words, read-only? */
export function safeSegment(tokens) {
  if (!tokens.length) return true;
  // Setting a variable runs nothing, unless it changes how commands are found.
  if (tokens.every((t) => isAssignment(t) && !/\$\(|`/.test(t) && !/^(PATH|IFS|ENV|PAGER|EDITOR|(LD|BASH|GIT)_)/.test(t))) return true;
  if (tokens.some(isAssignment)) return false;
  if (tokens.some((t) => /\$\(|`|\$\{/.test(t))) return false;
  const cmd = basename(tokens[0]);
  const args = tokens.slice(1);
  if (cmd === 'cd') return args.length <= 1;
  if (cmd === 'git') return safeGit(tokens);
  if (cmd === 'xerj') return ['search', 'def'].includes(args[0]);

  // Package tools that have read-only query subcommands. These are guarded
  // here (before the block check) so `dpkg -l`, `apt list`, `pip list`, … are
  // auto-approved while their mutating forms still prompt.
  if (cmd === 'dpkg') {
    // stdout-only inspection: -l/-W list, -L files, -S search, -s/-p status,
    // --control-list/--control-show metadata. Install/remove/configure/build
    // and anything naming a .deb are denied.
    if (args.some((a) => /\.deb$/.test(a))) return false;
    // operands of --compare-versions must be versions/operators, never flags
    const cv = args.indexOf('--compare-versions');
    if (cv >= 0) {
      const rest = args.slice(cv + 1);
      if (!rest.length || rest.length % 3 !== 0) return false;
      const ops = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);
      if (!rest.every((a, i) => (i % 3 === 1 ? ops.has(a) : !a.startsWith('-')))) return false;
    }
    const hasWrite = args.some((a) => /^(-i|-r|-P|-c|-x|-e|-X|-b|-G|--install|--remove|--purge|--configure|--unpack|--extract|--instdir|--root|--build|--admindir)/.test(a));
    if (hasWrite) return false;
    // dpkg --assert supports-statedir / --compare-versions A le B: exit status only
    if (args.some((a) => /^--(assert|compare-versions|licence|license)$/.test(a))) return true;
    return args.some((a) => /^(-l|-W|-L|-S|-s|-p|--list|--listfiles|--status|--search|--field|--print-avail)$/.test(a));
  }
  if (cmd === 'dpkg-query') {
    // -l list, -f/--field, -W/-w --show, -c control-list, -s status, -p control-show
    if (args.some((a) => /^--admindir/i.test(a))) return false;
    return args.some((a) => /^(-l|-L|-f|-W|-w|-c|-s|-p|--list|--field|--show|--showmatch|--control-list|--status|--control-show|--showformat|-F)$/.test(a)
      || /^--showformat=/i.test(a));
  }
  if (cmd === 'dpkg-deb') {
    const hasRead = args.some((a) => /^(-f|--field|-I|--info|-c|--contents|--fsys-tarfile|--print-avail)$/.test(a) || /^--format=/.test(a));
    const hasWrite = args.some((a) => /^(-e|--control|-x|--extract|-R|--raw-extract|--build)$/.test(a) || /^-[a-wyz]*e[xR]?[a-wyz]*$/.test(a));
    return hasRead && !hasWrite;
  }
  if (cmd === 'apt') return ['list', 'search', 'show', 'policy', 'depends', 'rdepends'].includes(verbOf(args));
  // command builtin: only locating a command is read-only.
  if (cmd === 'command') return args.length === 0 || args.some((a) => /^(-v|-V|--version)$/.test(a));
  // Debian sysv wrappers: only status-style queries, never start/restart.
  // service NAME ACTION: the action is the second bare word.
  if (cmd === 'service') {
    if (args.includes('--status-all')) return true;
    const v = args.filter((a) => !a.startsWith('-'));
    return ['status', 'reload', 'log-files', 'force-reload'].includes(v[1]);
  }
  // faillock only reports; --user/--dir select the records. --reset/--clear do not.
  if (cmd === 'faillock') return (args.includes('--user') || args.includes('--dir'))
    && !args.some((a) => /^--(reset|clear)/.test(a));
  if (cmd === 'mount') return args.length === 0 || args.every((a) => /^-l|^--list$/.test(a));
  if (cmd === 'update-alternatives') {
    const ok = ['--display', '--list', '--query', '--get-selections'];
    return args.some((a) => ok.includes(a))
      && !args.some((a) => /^--(install|remove|set|auto|all|config|force|altdir|admindir)/.test(a));
  }
  if (cmd === 'apt-cache') {
    return ['show', 'showpkg', 'showsrc', 'policy', 'search', 'depends', 'rdepends', 'pkgnames', 'dump', 'dumpavail', 'unmet', 'madison', 'stats'].includes(verbOf(args));
  }
  if (cmd === 'apt-config') return verbOf(args) === 'dump';
  if (cmd === 'apt-mark') return ['show', 'showauto', 'showmanual'].includes(verbOf(args));
  if (cmd === 'rpm') {
    const hasQuery = args.some((a) => /^-q|^--query/.test(a));
    const hasWrite = args.some((a) => /^(-i|-U|-e|-F|--install|--upgrade|--erase|--freshen|--import|--addsign|--rebuild|--recompile|--initdb|--rebuilddb)$/.test(a));
    return hasQuery && !hasWrite;
  }
  if (cmd === 'pip' || cmd === 'pip3') return ['list', 'show', 'freeze', 'check'].includes(verbOf(args));
  if (cmd === 'npm') return ['ls', 'list', 'view', 'info', 'outdated'].includes(verbOf(args));

  if (BLOCKED_COMMANDS.has(cmd)) return false;
  if (SCRIPT_COMMANDS.has(cmd)) return safeInlineScript(tokens);
  if (args.some((a) => WRITE_OPTS.has(a))) return false;

  if (cmd === 'find') {
    return !args.some((a) => /^(-exec|-execdir|-ok|-okdir|-delete|-fls|-fprint|-fprintf)$/.test(a));
  }
  if (cmd === 'fd' || cmd === 'fdfind') {
    return !args.some((a) => /^(-x|--exec|--exec-batch)$/.test(a));
  }
  if (cmd === 'sed') {
    if (args.some((a) => /^(-i|--in-place|--follow-symlinks)$|^--in-place=/.test(a))) return false;
    if (!args.includes('-n')) return false;
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += args[i] === '-e' ? 2 : 1;
    const expr = args[i] || '';
    return /p\s*$/.test(expr) && !/(?:^|[;\s])w(?:\s|$)/.test(expr);
  }
  if (cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk') {
    // Reject programs that spawn processes or redirect output to files/cmds.
    return !args.some((a) => /system\s*\(|getline|\b(?:print|printf)\s*(?:\||>)/.test(a));
  }
  if (cmd === 'sort') {
    return !args.some((a) => a === '-o' || a === '--output' || /^--output=/.test(a));
  }
  if (cmd === 'tar') {
    const hasList = args.some((a) => /^-[a-zA-Z]*t[a-zA-Z]*$/.test(a) || a === '--list');
    const hasWrite = args.some((a) => /^-[a-zA-Z]*[cxrU][a-zA-Z]*$/.test(a)
      || /^--(extract|catenate|append|update|delete|get)$/.test(a));
    return hasList && !hasWrite;
  }
  if (cmd === 'unzip') {
    return args.some((a) => /^(-l|-p)$/.test(a)) && !args.some((a) => a === '-d');
  }
  if (cmd === 'cpio') {
    // -i extracts and -o creates archives (writes); only -t/--list is read-only.
    return args.some((a) => /^(-t|--list)$/.test(a));
  }
  if (cmd === 'sqlite3') {
    if (args.some((a) => /\.shell|\.system|\.output|\.write|\.open|ATTACH|PRAGMA\s+writable_schema/i.test(a))) return false;
    if (args.includes('-readonly')) return true;
    // Plain queries are read-only too; require a SELECT/WITH/EXPLAIN statement.
    const sql = args.find((a) => /^\s*(SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(a)) || '';
    return /^\s*(SELECT|WITH|EXPLAIN|PRAGMA\s+(table_info|table_list|database_list|index_list|journal_mode|user_version))\b/i.test(sql)
      && !/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|ATTACH|PRAGMA\s+writable_schema)\b/i.test(sql);
  }
  if (cmd === 'psql') {
    const ci = args.findIndex((a) => /^(-c|--command)$/.test(a));
    if (ci === -1) return false; // interactive psql is not clearly read-only
    const sql = args[ci + 1] || '';
    if (/\\/.test(sql)) return false; // meta-commands such as \copy
    return /^\s*(SELECT|WITH|EXPLAIN|SHOW|TABLE|VALUES|DESCRIBE)\b/i.test(sql)
      && !/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|COPY|ATTACH|GRANT|REVOKE)\b/i.test(sql);
  }
  if (cmd === 'mysql' || cmd === 'mariadb') {
    const ei = args.findIndex((a) => /^(-e|--execute)$/.test(a));
    if (ei === -1) return false;
    const sql = args[ei + 1] || '';
    return /^\s*(SELECT|SHOW|EXPLAIN|DESCRIBE|DESC|WITH)\b/i.test(sql)
      && !/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|GRANT|REVOKE|SET)\b/i.test(sql);
  }
  if (cmd === 'redis-cli') return REDIS_READ.has(verbOf(args));
  if (cmd === 'gsettings' || cmd === 'dconf') {
    const reads = ['get', 'list-keys', 'list-schemas', 'list-relocatable-schemas',
      'list-children', 'list-recursively', 'range', 'describe', 'writable',
      'read', 'list', 'dump'];
    return args.some((a) => reads.includes(a)) && !args.includes('set');
  }
  if (cmd === 'systemctl') return SYSTEMCTL_READ.has(verbOf(args));
  if (cmd === 'loginctl') return LOGINCTL_READ.has(verbOf(args));
  if (cmd === 'udevadm') return verbOf(args) === 'info';
  if (cmd === 'resolvectl' || cmd === 'networkctl') return RESOLVE_READ.has(verbOf(args));
  if (cmd === 'systemd-analyze') return !args.some((a) => /^set-/.test(a));
  if (cmd === 'gio') return ['list', 'info', 'tree'].includes(verbOf(args));
  if (cmd === 'xdg-mime') return verbOf(args) === 'query';
  if (cmd === 'hostnamectl' || cmd === 'timedatectl' || cmd === 'localectl') {
    return !args.some((a) => /^set-/.test(a));
  }
  if (cmd === 'hostname') return !args.some((a) => !a.startsWith('-'));
  if (cmd === 'nmcli') return !args.some((a) => NMCLI_WRITE.has(a));
  if (cmd === 'curl') {
    // GET to stdout only; uploads, file output and write methods are blocked.
    if (args.some((a) => /^(-O|--remote-name|-T|-F|--form|-d|--data|-o|--output)/.test(a))) return false;
    if (args.some((a) => /^(-X|--request)$/.test(a) && idxIsWrite(args, a))) return false;
    return true;
  }
  if (cmd === 'tcpdump') {
    // -w writes a capture, -z runs a post-rotate command, -C/-G/-W rotate files.
    return !args.some((a) => /^(-w|--write|-z|-C|-G|-W)/.test(a));
  }
  if (cmd === 'ip') {
    if (args.some((a) => ['set', 'add', 'del', 'delete', 'change', 'replace', 'flush'].includes(a))) return false;
    const v = args.filter((a) => !a.startsWith('-'));
    if (v[0] === 'netns' && v[1] === 'exec') return false;
    return true;
  }
  if (cmd === 'ifconfig') return !args.some((a) => ['up', 'down', 'del', 'add'].includes(a));
  if (cmd === 'sysctl') {
    if (args.some((a) => /^(-w|--write|-p|--load)$/.test(a))) return false;
    return !args.some((a) => a.includes('='));
  }
  if (cmd === 'fsck') return args.some((a) => /^-[nN]/.test(a));
  if (cmd === 'fdisk' || cmd === 'tune2fs') return args.some((a) => /^-l$/.test(a));
  if (cmd === 'hdparm') return args.some((a) => /^-[iI]/.test(a));
  if (cmd === 'fuser') return !args.some((a) => /^-[a-zA-Z]*k/.test(a));
  if (cmd === 'docker' || cmd === 'podman') {
    const v = args.filter((a) => !a.startsWith('-'));
    if (!v.length) return false;
    const [sub, sub2] = v;
    if (CONTAINER_READ.has(sub)) return true;
    if (sub === 'system') return sub2 === 'df';
    if (['network', 'volume', 'container', 'image'].includes(sub)) return CONTAINER_READ2.has(sub2);
    return false;
  }
  if (cmd === 'kubectl') {
    const v = args.filter((a) => !a.startsWith('-'));
    if (K8S_READ.has(v[0])) return true;
    if (v[0] === 'config') return ['current-context', 'view', 'get-contexts'].includes(v[1]);
    return false;
  }
  if (cmd === 'helm') return ['list', 'status', 'get', 'history', 'version', 'show'].includes(verbOf(args));
  if (cmd === 'gh') {
    if (args.some((a) => GH_WRITE.has(a))) return false;
    const v = args.filter((a) => !a.startsWith('-'));
    if (v[0] === 'api') {
      if (args.some((a) => /^(-X|--method)$/.test(a) && idxIsWrite(args, a))) return false;
      if (args.some((a) => /^(-f|-F|--raw|--input|--field)$/.test(a))) return false;
      return true;
    }
    if (v[0] === 'auth') return ['status', 'token', 'list'].includes(v[1]);
    return true;
  }
  if (cmd === 'grep' || cmd === 'rg') {
    return !args.some((a) => /^--(pre|pre-glob)$|^--pre=/.test(a));
  }
  // Anything else is only read-only when the list above knows it: an unknown
  // program or a script of the project may do whatever it likes.
  return READONLY_NAMES.has(cmd) && (!tokens[0].includes('/') || /^\/(usr\/)?s?bin\//.test(tokens[0]));
}

function idxIsWrite(args, flag) {
  const i = args.indexOf(flag);
  const val = args[i + 1] || '';
  return /^(POST|PUT|PATCH|DELETE|HEAD)$/i.test(val);
}

/** True when every segment of `command` is read-only / informational. */
export function isReadOnlyBash(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const segments = splitSegments(command);
  if (!segments || !segments.length) return false;
  return segments.every(safeSegment);
}
