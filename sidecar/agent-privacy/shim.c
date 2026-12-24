// LD_PRELOAD shim for the T3 Code desktop app. Packaged Electron strips NODE_OPTIONS from its main
// process, so the backend it starts never sees it. This restores it in the backend alone.
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((constructor)) static void agent_privacy(int argc, char **argv) {
  const char *hook = getenv("T3CODE_AGENT_PRIVACY_HOOK");
  if (!hook || !getenv("ELECTRON_RUN_AS_NODE")) return;
  int backend = 0, bootstrap = 0;
  for (int i = 1; i < argc; i++) {
    size_t length = strlen(argv[i]);
    if (length >= 8 && strcmp(argv[i] + length - 8, "/bin.mjs") == 0) backend = 1;
    if (strcmp(argv[i], "--bootstrap-fd") == 0) bootstrap = 1;
  }
  if (!backend || !bootstrap) return;
  unsetenv("LD_PRELOAD");
  // A missing hook would stop the backend from starting. check.sh reports that it is not loaded.
  if (access(hook, R_OK) != 0) return;
  const char *existing = getenv("NODE_OPTIONS");
  char options[8192];
  int length = snprintf(options, sizeof options, "%s%s--require \"%s\"", existing ? existing : "",
                        existing ? " " : "", hook);
  if (length > 0 && (size_t)length < sizeof options) setenv("NODE_OPTIONS", options, 1);
}
