/*
 * sand-session: keep a terminal program alive when the terminal disconnects.
 *
 *   sand-session <name> <command> [args...]
 *
 * If the session <name> does not exist, the program starts <command> in a new
 * pseudo terminal that a background process (the keeper) owns. Then it
 * connects this terminal to the session. If the session exists, the program
 * only connects.
 *
 * The program passes all bytes through with no change. It is not a terminal
 * emulator, thus the key bindings of the command are not changed.
 *
 * Detach key: Ctrl-\. The client knows the one-byte form and the escape
 * sequence forms that terminals send when the command sets an extended
 * keyboard mode (kitty keyboard protocol, xterm modifyOtherKeys,
 * win32-input-mode).
 *
 * The keeper records the terminal modes that the command sets. It sends them
 * again when a client connects, because the client sets the terminal back to
 * its default modes when it disconnects.
 *
 * A pseudo terminal has one size. When more than one client is connected, the
 * size is the size of the client that was used last (the owner): the client
 * that connected last or that sent input last. The size of a different client
 * is kept, and it is applied when that client sends input.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#define MAX_CLIENTS 16
#define MAX_MODES 64
#define FRAME_DATA 'd'
#define FRAME_SIZE 'w'

static void write_all(int fd, const void *data, size_t length) {
  const char *p = data;
  while (length > 0) {
    ssize_t n = write(fd, p, length);
    if (n < 0) {
      if (errno == EINTR) continue;
      return;
    }
    p += n;
    length -= (size_t)n;
  }
}

/* Read the numbers of a CSI parameter text, for example "27;5;92". */
static int parse_numbers(const char *text, int length, int *out, int max, char separator) {
  int count = 0, value = -1;
  for (int i = 0; i <= length; i++) {
    if (i < length && text[i] >= '0' && text[i] <= '9') {
      value = (value < 0 ? 0 : value) * 10 + (text[i] - '0');
    } else if (i == length || text[i] == separator) {
      if (count < max) out[count++] = value;
      value = -1;
    } else {
      /* A character that is not a digit or the separator ends the number. */
      if (count < max) out[count++] = value;
      value = -1;
      while (i < length && text[i] != separator) i++;
    }
  }
  return count;
}

/* ------------------------------------------------------------------------ */
/* Keeper: mode recorder                                                    */
/* ------------------------------------------------------------------------ */

static int mode_number[MAX_MODES];
static int mode_is_on[MAX_MODES];
static int mode_count;
static int kitty_stack[16];
static int kitty_depth;
static int other_keys;

static void set_mode(int number, int on) {
  /* 2026 is "synchronized output". It is on only for a short time. */
  if (number < 0 || number == 2026) return;
  for (int i = 0; i < mode_count; i++) {
    if (mode_number[i] == number) {
      mode_is_on[i] = on;
      return;
    }
  }
  if (mode_count < MAX_MODES) {
    mode_number[mode_count] = number;
    mode_is_on[mode_count++] = on;
  }
}

static void record_sequence(const char *params, int length, char final) {
  int numbers[8];
  if (length > 0 && params[0] == '?' && (final == 'h' || final == 'l')) {
    int count = parse_numbers(params + 1, length - 1, numbers, 8, ';');
    for (int i = 0; i < count; i++) set_mode(numbers[i], final == 'h');
  } else if (final == 'u' && length > 0 && params[0] == '>') {
    parse_numbers(params + 1, length - 1, numbers, 1, ';');
    if (kitty_depth < 16) kitty_stack[kitty_depth++] = numbers[0] < 0 ? 0 : numbers[0];
  } else if (final == 'u' && length > 0 && params[0] == '<') {
    int count = parse_numbers(params + 1, length - 1, numbers, 1, ';');
    int pops = count > 0 && numbers[0] > 0 ? numbers[0] : 1;
    kitty_depth = kitty_depth > pops ? kitty_depth - pops : 0;
  } else if (final == 'u' && length > 0 && params[0] == '=') {
    int count = parse_numbers(params + 1, length - 1, numbers, 2, ';');
    int flags = numbers[0] < 0 ? 0 : numbers[0];
    int how = count > 1 && numbers[1] > 0 ? numbers[1] : 1;
    if (kitty_depth == 0) kitty_stack[kitty_depth++] = 0;
    int *top = &kitty_stack[kitty_depth - 1];
    if (how == 1) *top = flags;
    if (how == 2) *top |= flags;
    if (how == 3) *top &= ~flags;
  } else if (final == 'm' && length > 0 && params[0] == '>') {
    int count = parse_numbers(params + 1, length - 1, numbers, 2, ';');
    if (count > 0 && numbers[0] == 4) other_keys = count > 1 && numbers[1] > 0 ? numbers[1] : 0;
  }
}

/* Look at the output of the command and record the mode sequences. */
static void record_output(const char *data, int length) {
  static int state; /* 0: text, 1: after ESC, 2: in CSI */
  static char params[64];
  static int count;
  for (int i = 0; i < length; i++) {
    unsigned char c = (unsigned char)data[i];
    if (state == 0) {
      if (c == 0x1b) state = 1;
    } else if (state == 1) {
      if (c == '[') {
        state = 2;
        count = 0;
      } else {
        state = c == 0x1b ? 1 : 0;
      }
    } else if (c >= 0x40 && c <= 0x7e) {
      record_sequence(params, count, (char)c);
      state = 0;
    } else if (c >= 0x20 && c <= 0x3f && count < (int)sizeof(params)) {
      params[count++] = (char)c;
    } else {
      state = c == 0x1b ? 1 : 0;
    }
  }
}

/* Send the recorded modes to a client that connects. */
static void replay_modes(int fd) {
  char text[32];
  for (int i = 0; i < mode_count; i++) {
    if (!mode_is_on[i]) continue;
    int n = snprintf(text, sizeof(text), "\033[?%dh", mode_number[i]);
    write_all(fd, text, (size_t)n);
  }
  if (other_keys > 0) {
    int n = snprintf(text, sizeof(text), "\033[>4;%dm", other_keys);
    write_all(fd, text, (size_t)n);
  }
  if (kitty_depth > 0) {
    int n = snprintf(text, sizeof(text), "\033[>%du", kitty_stack[kitty_depth - 1]);
    write_all(fd, text, (size_t)n);
  }
}

/* ------------------------------------------------------------------------ */
/* Keeper: main loop                                                        */
/* ------------------------------------------------------------------------ */

struct client {
  int fd;
  int sized;
  int rows;
  int cols;
  unsigned char buffer[8192];
  int fill;
};

static struct client clients[MAX_CLIENTS];

/* The client whose size the pseudo terminal has. */
static struct client *owner;

static void set_size(int pty, int rows, int cols, int force_redraw) {
  struct winsize size = {0};
  if (rows < 1 || cols < 1) return;
  if (force_redraw && cols > 1) {
    /* A size change makes the command draw the full screen again. */
    size.ws_row = (unsigned short)rows;
    size.ws_col = (unsigned short)(cols - 1);
    ioctl(pty, TIOCSWINSZ, &size);
    usleep(60 * 1000);
  }
  size.ws_row = (unsigned short)rows;
  size.ws_col = (unsigned short)cols;
  ioctl(pty, TIOCSWINSZ, &size);
}

static void drop_client(struct client *c, int pty) {
  close(c->fd);
  c->fd = -1;
  if (owner != c) return;
  owner = NULL;
  /* The screen gets the size of a client that stays. */
  for (int i = 0; i < MAX_CLIENTS; i++) {
    if (clients[i].fd >= 0 && clients[i].sized) owner = &clients[i];
  }
  if (owner && (owner->rows != c->rows || owner->cols != c->cols)) set_size(pty, owner->rows, owner->cols, 0);
}

/*
 * True if the bytes are an answer of the terminal to a question of the command
 * (cursor position, device attributes, mode report, focus lost, a colour).
 * All connected terminals send such answers, thus they do not show which
 * terminal the person uses.
 */
static int is_report(const unsigned char *data, int length) {
  if (length < 3 || data[0] != 0x1b) return 0;
  if (data[1] == ']' || data[1] == 'P') return 1;
  if (data[1] != '[') return 0;
  unsigned char final = data[length - 1];
  if (final == 'R' || final == 'c' || final == 'n' || final == 't' || final == 'y' || final == 'O') return 1;
  return final == 'u' && data[2] == '?';
}

/* The person uses this client: the pseudo terminal gets its size. */
static void make_owner(struct client *c, int pty) {
  if (owner == c || !c->sized) return;
  int differs = !owner || owner->rows != c->rows || owner->cols != c->cols;
  owner = c;
  if (differs) set_size(pty, c->rows, c->cols, 0);
}

static void handle_client_data(struct client *c, int pty) {
  ssize_t n = read(c->fd, c->buffer + c->fill, sizeof(c->buffer) - (size_t)c->fill);
  if (n <= 0) {
    drop_client(c, pty);
    return;
  }
  c->fill += (int)n;
  int offset = 0;
  while (c->fill - offset >= 3) {
    unsigned char type = c->buffer[offset];
    int length = (c->buffer[offset + 1] << 8) | c->buffer[offset + 2];
    if (length > (int)sizeof(c->buffer) - 3) {
      drop_client(c, pty);
      return;
    }
    if (c->fill - offset - 3 < length) break;
    unsigned char *payload = c->buffer + offset + 3;
    if (type == FRAME_DATA) {
      if (!is_report(payload, length)) make_owner(c, pty);
      write_all(pty, payload, (size_t)length);
    } else if (type == FRAME_SIZE && length == 4) {
      int rows = (payload[0] << 8) | payload[1], cols = (payload[2] << 8) | payload[3];
      if (rows >= 1 && cols >= 1) {
        c->rows = rows;
        c->cols = cols;
        if (!c->sized) {
          /* A client that connects is the owner. The command draws the full screen for it. */
          c->sized = 1;
          owner = c;
          set_size(pty, rows, cols, 1);
        } else if (owner == c) {
          set_size(pty, rows, cols, 0);
        }
      }
    }
    offset += 3 + length;
  }
  memmove(c->buffer, c->buffer + offset, (size_t)(c->fill - offset));
  c->fill -= offset;
}

static void keeper(int listener, const char *path, char **command) {
  int pty;
  struct winsize size = {.ws_row = 24, .ws_col = 80};
  pid_t child = forkpty(&pty, NULL, NULL, &size);
  if (child < 0) _exit(1);
  if (child == 0) {
    close(listener);
    execvp(command[0], command);
    fprintf(stderr, "sand-session: cannot start \"%s\": %s\r\n", command[0], strerror(errno));
    _exit(127);
  }
  for (int i = 0; i < MAX_CLIENTS; i++) clients[i].fd = -1;

  for (;;) {
    struct pollfd fds[2 + MAX_CLIENTS];
    int index[MAX_CLIENTS];
    int count = 2;
    fds[0] = (struct pollfd){.fd = pty, .events = POLLIN};
    fds[1] = (struct pollfd){.fd = listener, .events = POLLIN};
    for (int i = 0; i < MAX_CLIENTS; i++) {
      if (clients[i].fd < 0) continue;
      index[count - 2] = i;
      fds[count++] = (struct pollfd){.fd = clients[i].fd, .events = POLLIN};
    }
    if (poll(fds, (nfds_t)count, -1) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (fds[0].revents) {
      char data[8192];
      ssize_t n = read(pty, data, sizeof(data));
      if (n <= 0) break; /* The command stopped. */
      record_output(data, (int)n);
      for (int i = 0; i < MAX_CLIENTS; i++) {
        if (clients[i].fd >= 0 && clients[i].sized) write_all(clients[i].fd, data, (size_t)n);
      }
    }
    for (int k = 2; k < count; k++) {
      if (fds[k].revents) handle_client_data(&clients[index[k - 2]], pty);
    }
    if (fds[1].revents & POLLIN) {
      int fd = accept(listener, NULL, NULL);
      int slot = -1;
      for (int i = 0; i < MAX_CLIENTS; i++) {
        if (clients[i].fd < 0) slot = i;
      }
      if (fd >= 0 && slot < 0) close(fd);
      if (fd >= 0 && slot >= 0) {
        struct timeval timeout = {.tv_sec = 2};
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
        clients[slot] = (struct client){.fd = fd};
        replay_modes(fd);
      }
    }
  }
  unlink(path);
  for (int i = 0; i < MAX_CLIENTS; i++) {
    if (clients[i].fd >= 0) close(clients[i].fd);
  }
  int status;
  waitpid(child, &status, 0);
  _exit(0);
}

/* ------------------------------------------------------------------------ */
/* Client                                                                   */
/* ------------------------------------------------------------------------ */

static volatile sig_atomic_t size_changed = 1;
static volatile sig_atomic_t must_stop;

static void on_winch(int signal_number) {
  (void)signal_number;
  size_changed = 1;
}

static void on_stop(int signal_number) {
  (void)signal_number;
  must_stop = 1;
}

/* True if the modifier value of a key sequence is "Ctrl only". */
static int is_ctrl_only(int modifiers) {
  if (modifiers < 1) return 0;
  /* Ignore the caps lock (64) and num lock (128) bits. */
  return ((modifiers - 1) & ~(64 | 128)) == 4;
}

/*
 * Find the detach key (Ctrl-\) in the input. Return the index of its first
 * byte, or -1.
 */
static int find_detach(const unsigned char *data, int length) {
  for (int i = 0; i < length; i++) {
    if (data[i] == 0x1c) return i;
    if (data[i] != 0x1b || i + 2 >= length || data[i + 1] != '[') continue;
    int end = i + 2;
    while (end < length && data[end] >= 0x30 && data[end] <= 0x3f) end++;
    if (end >= length) return -1;
    const char *params = (const char *)data + i + 2;
    int size = end - (i + 2);
    int fields[8];
    int count = parse_numbers(params, size, fields, 8, ';');
    char final = (char)data[end];
    if (final == 'u' && count >= 2 && fields[0] == 92) {
      /* kitty keyboard protocol: CSI 92 ; modifiers [: event] u. Event 3 is a key release. */
      const char *second = memchr(params, ';', (size_t)size);
      int sub[2] = {-1, -1};
      int rest = size - (int)(second + 1 - params);
      const char *field_end = memchr(second + 1, ';', (size_t)rest);
      if (field_end) rest = (int)(field_end - (second + 1));
      parse_numbers(second + 1, rest, sub, 2, ':');
      if (is_ctrl_only(sub[0]) && sub[1] != 3) return i;
    }
    if (final == '~' && count >= 3 && fields[0] == 27 && fields[2] == 92 && is_ctrl_only(fields[1])) {
      return i; /* xterm modifyOtherKeys: CSI 27 ; modifiers ; 92 ~ */
    }
    if (final == '_' && count >= 4 && fields[2] == 0x1c && fields[3] == 1) {
      return i; /* win32-input-mode: CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _ */
    }
    i = end;
  }
  return -1;
}

static void send_frame(int fd, char type, const unsigned char *data, int length) {
  unsigned char header[3] = {(unsigned char)type, (unsigned char)(length >> 8), (unsigned char)length};
  write_all(fd, header, 3);
  write_all(fd, data, (size_t)length);
}

static void send_size(int fd) {
  struct winsize size;
  if (ioctl(STDIN_FILENO, TIOCGWINSZ, &size) < 0 || size.ws_row == 0 || size.ws_col == 0) {
    /* Not a terminal. Use a default size, because the keeper waits for a size. */
    size.ws_row = 24;
    size.ws_col = 80;
  }
  unsigned char data[4] = {
      (unsigned char)(size.ws_row >> 8), (unsigned char)size.ws_row,
      (unsigned char)(size.ws_col >> 8), (unsigned char)size.ws_col};
  send_frame(fd, FRAME_SIZE, data, 4);
}

/* Set the terminal back to its default modes. */
static const char RESET_TERMINAL[] =
    "\033[<99u"        /* kitty keyboard protocol: remove all pushed modes */
    "\033[>4;0m"       /* xterm modifyOtherKeys off */
    "\033[?1000l\033[?1002l\033[?1003l\033[?1006l" /* mouse reports off */
    "\033[?1004l"      /* focus reports off */
    "\033[?2004l"      /* bracketed paste off */
    "\033[?2031l\033[?5522l"
    "\033[?1049l"      /* leave the alternate screen */
    "\033[?1l\033>"    /* normal cursor keys and keypad */
    "\033[?7h"         /* line wrap on */
    "\033[0m\033[0 q\033[?25h"; /* default colors, default cursor, cursor on */

static int run_client(int sock, const char *name) {
  struct termios saved, raw;
  int is_terminal = tcgetattr(STDIN_FILENO, &saved) == 0;
  if (is_terminal) {
    raw = saved;
    cfmakeraw(&raw);
    tcsetattr(STDIN_FILENO, TCSANOW, &raw);
  }
  struct sigaction action = {0};
  action.sa_handler = on_winch;
  sigaction(SIGWINCH, &action, NULL);
  action.sa_handler = on_stop;
  sigaction(SIGTERM, &action, NULL);
  sigaction(SIGHUP, &action, NULL);
  sigaction(SIGINT, &action, NULL);

  const char *end_text = "session ended";
  int input_open = 1;
  while (!must_stop) {
    if (size_changed) {
      size_changed = 0;
      send_size(sock);
    }
    struct pollfd fds[2] = {
        {.fd = sock, .events = POLLIN},
        {.fd = input_open ? STDIN_FILENO : -1, .events = POLLIN},
    };
    if (poll(fds, 2, -1) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (fds[0].revents) {
      char data[8192];
      ssize_t n = read(sock, data, sizeof(data));
      if (n <= 0) break; /* The command stopped. */
      write_all(STDOUT_FILENO, data, (size_t)n);
    }
    if (fds[1].revents) {
      unsigned char data[4096];
      ssize_t n = read(STDIN_FILENO, data, sizeof(data));
      if (n <= 0) {
        /* No more input (not a terminal). Stay connected for the output. */
        input_open = 0;
        continue;
      }
      int detach = find_detach(data, (int)n);
      if (detach > 0) send_frame(sock, FRAME_DATA, data, detach);
      if (detach >= 0) {
        end_text = "detached";
        must_stop = 2;
        break;
      }
      send_frame(sock, FRAME_DATA, data, (int)n);
    }
  }
  if (must_stop == 1) end_text = "detached";
  close(sock);

  write_all(STDOUT_FILENO, RESET_TERMINAL, sizeof(RESET_TERMINAL) - 1);
  if (is_terminal) {
    /* Discard the input that is on its way, for example a key release report. */
    struct pollfd input = {.fd = STDIN_FILENO, .events = POLLIN};
    char discard[256];
    while (poll(&input, 1, 150) > 0 && read(STDIN_FILENO, discard, sizeof(discard)) > 0) {
    }
    tcsetattr(STDIN_FILENO, TCSANOW, &saved);
  }
  char text[160];
  int n = snprintf(text, sizeof(text), "\r\n[sand-session %s: %s]\r\n", name, end_text);
  write_all(STDOUT_FILENO, text, (size_t)n);
  return 0;
}

/* ------------------------------------------------------------------------ */

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: sand-session <name> <command> [args...]\n");
    return 2;
  }
  if (!getenv("TERM")) setenv("TERM", "xterm-256color", 1);
  signal(SIGPIPE, SIG_IGN);

  struct sockaddr_un address = {.sun_family = AF_UNIX};
  snprintf(address.sun_path, sizeof(address.sun_path), "/tmp/sand-session-%s.sock", argv[1]);

  int sock = socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) {
    perror("sand-session: socket");
    return 1;
  }
  if (connect(sock, (struct sockaddr *)&address, sizeof(address)) == 0) {
    return run_client(sock, argv[1]);
  }

  /* No session. Start the keeper, then connect. */
  unlink(address.sun_path);
  int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  mode_t old_mask = umask(0077);
  if (listener < 0 || bind(listener, (struct sockaddr *)&address, sizeof(address)) < 0 ||
      listen(listener, 8) < 0) {
    perror("sand-session: cannot make the session socket");
    return 1;
  }
  umask(old_mask);

  pid_t pid = fork();
  if (pid < 0) {
    perror("sand-session: fork");
    return 1;
  }
  if (pid == 0) {
    /* The keeper has no terminal and its own session. */
    close(sock);
    setsid();
    if (fork() != 0) _exit(0);
    int null = open("/dev/null", O_RDWR);
    dup2(null, STDIN_FILENO);
    dup2(null, STDOUT_FILENO);
    dup2(null, STDERR_FILENO);
    if (null > STDERR_FILENO) close(null);
    keeper(listener, address.sun_path, argv + 2);
    _exit(0);
  }
  close(listener);
  waitpid(pid, NULL, 0);
  if (connect(sock, (struct sockaddr *)&address, sizeof(address)) < 0) {
    perror("sand-session: cannot connect to the new session");
    return 1;
  }
  return run_client(sock, argv[1]);
}
