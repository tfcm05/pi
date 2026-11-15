#ifndef PI_SUPERVISOR_H
#define PI_SUPERVISOR_H

/*
 * Run the daemon supervisor: listen on the Unix socket, maintain a Node
 * worker pool, dispatch OP_RUN requests, and exit after the idle window.
 * Does not return on the normal path; calls _exit.
 *
 * node_path is the Node (or wrapper) executable used to spawn workers.
 * It may be NULL or empty when real_bin is itself executable; in that
 * case workers are started with execvp("node", ...) if real_bin is not
 * an ELF image. addon_path may be NULL.
 */
void pi_supervisor_run(const char *node_path, const char *real_bin, const char *addon_path);

#endif
