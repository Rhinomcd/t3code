// LD_PRELOAD shim for the T3 Code desktop app. Packaged Electron strips NODE_OPTIONS from its main
// process, so the backend it starts never sees it. This restores it in the backend alone.
#define _GNU_SOURCE
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((constructor)) static void agent_privacy(int argc, char **argv) {
  const char *hook = getenv("T3CODE_AGENT_PRIVACY_HOOK");
  if (!hook || access(hook, R_OK) != 0 || !getenv("ELECTRON_RUN_AS_NODE")) return;
  int backend = 0, bootstrap = 0;
  for (int i = 1; i < argc; i++) {
    size_t length = strlen(argv[i]);
    if (length >= 8 && strcmp(argv[i] + length - 8, "/bin.mjs") == 0) backend = 1;
    if (strcmp(argv[i], "--bootstrap-fd") == 0) bootstrap = 1;
  }
  if (!backend || !bootstrap) return;
  char options[4096] = "--require ";
  if (strlen(hook) + strlen(options) >= sizeof options) return;
  setenv("NODE_OPTIONS", strcat(options, hook), 1);
  unsetenv("LD_PRELOAD");
}
