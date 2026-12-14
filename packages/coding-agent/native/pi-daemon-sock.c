#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "pi-protocol.h"

#include <stdlib.h>
#include <fcntl.h>
#include <unistd.h>

#include <node_api.h>

static void throw_error(napi_env env, const char *msg) {
	napi_throw_error(env, NULL, msg ? msg : "unknown error");
}

static int get_int_arg(napi_env env, napi_value value, int *out) {
	int64_t v = 0;
	if (napi_get_value_int64(env, value, &v) != napi_ok) return -1;
	*out = (int)v;
	return 0;
}

static napi_value napi_dup(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value args[1];
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
	int fd = -1;
	if (argc < 1 || get_int_arg(env, args[0], &fd) != 0 || fd < 0) {
		throw_error(env, "dup requires an fd");
		return NULL;
	}
	int n = dup(fd);
	if (n < 0) {
		throw_error(env, "dup failed");
		return NULL;
	}
	int flags = fcntl(n, F_GETFD);
	if (flags >= 0) fcntl(n, F_SETFD, flags | FD_CLOEXEC);
	napi_value result;
	napi_create_int32(env, n, &result);
	return result;
}

static napi_value napi_dup2(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value args[2];
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
	int fd = -1, fd2 = -1;
	if (argc < 2 || get_int_arg(env, args[0], &fd) != 0 || get_int_arg(env, args[1], &fd2) != 0) {
		throw_error(env, "dup2 requires two fds");
		return NULL;
	}
	if (dup2(fd, fd2) < 0) {
		throw_error(env, "dup2 failed");
		return NULL;
	}
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	return undefined;
}

static napi_value napi_close_fd(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value args[1];
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
	int fd = -1;
	if (argc < 1 || get_int_arg(env, args[0], &fd) != 0) {
		throw_error(env, "closeFd requires an fd");
		return NULL;
	}
	if (fd >= 0) close(fd);
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	return undefined;
}

static napi_value napi_reply(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value args[2];
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
	int fd = -1;
	int exit_code = 0;
	if (argc < 2 || get_int_arg(env, args[0], &fd) != 0 || get_int_arg(env, args[1], &exit_code) != 0) {
		throw_error(env, "reply requires clientFd and exitCode");
		return NULL;
	}
	char err[512];
	if (pi_send_reply(fd, exit_code, err, sizeof(err)) != 0) {
		throw_error(env, err[0] ? err : "reply failed");
		return NULL;
	}
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	return undefined;
}

static napi_value napi_notify(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value args[1];
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
	int fd = -1;
	if (argc < 1 || get_int_arg(env, args[0], &fd) != 0) {
		throw_error(env, "notify requires a control fd");
		return NULL;
	}
	char err[512];
	if (pi_send_op(fd, PI_OP_EXIT, err, sizeof(err)) != 0) {
		throw_error(env, err[0] ? err : "notify failed");
		return NULL;
	}
	napi_value undefined;
	napi_get_undefined(env, &undefined);
	return undefined;
}

static napi_value string_or_empty(napi_env env, const char *s) {
	napi_value v;
	napi_create_string_utf8(env, s ? s : "", NAPI_AUTO_LENGTH, &v);
	return v;
}

static napi_value string_array(napi_env env, char **items, uint32_t count) {
	napi_value arr;
	napi_create_array_with_length(env, count, &arr);
	for (uint32_t i = 0; i < count; i++) {
		napi_value str = string_or_empty(env, items ? items[i] : "");
		napi_set_element(env, arr, i, str);
	}
	return arr;
}

static napi_value request_to_js(napi_env env, pi_request *req) {
	napi_value obj;
	napi_create_object(env, &obj);
	napi_value v;
	napi_create_uint32(env, req->op, &v);
	napi_set_named_property(env, obj, "op", v);
	napi_set_named_property(env, obj, "cwd", string_or_empty(env, req->cwd));
	napi_set_named_property(env, obj, "argv", string_array(env, req->argv, req->argc));
	napi_set_named_property(env, obj, "env", string_array(env, req->envp, req->envc));
	napi_create_int32(env, req->client_fd, &v);
	napi_set_named_property(env, obj, "clientFd", v);
	napi_create_int32(env, req->stdin_fd, &v);
	napi_set_named_property(env, obj, "stdinFd", v);
	napi_create_int32(env, req->stdout_fd, &v);
	napi_set_named_property(env, obj, "stdoutFd", v);
	napi_create_int32(env, req->stderr_fd, &v);
	napi_set_named_property(env, obj, "stderrFd", v);
	/* JS now owns the fds. */
	req->client_fd = -1;
	req->stdin_fd = -1;
	req->stdout_fd = -1;
	req->stderr_fd = -1;
	return obj;
}

typedef struct {
	napi_async_work work;
	napi_deferred deferred;
	int fd;
	int timeout_ms;
	int rc;
	char err[512];
	pi_request req;
} RecvWork;

static void recv_work_execute(napi_env env, void *data) {
	(void)env;
	RecvWork *work = data;
	work->err[0] = '\0';
	work->rc = pi_recv_work(work->fd, work->timeout_ms, &work->req, work->err, sizeof(work->err));
}

static void recv_work_complete(napi_env env, napi_status status, void *data) {
	RecvWork *work = data;
	napi_deferred deferred = work->deferred;
	if (status != napi_ok) {
		napi_value err;
		napi_create_string_utf8(env, "recvWork cancelled", NAPI_AUTO_LENGTH, &err);
		napi_value ex;
		napi_create_error(env, NULL, err, &ex);
		napi_reject_deferred(env, deferred, ex);
	} else if (work->rc == -2) {
		napi_value nullv;
		napi_get_null(env, &nullv);
		napi_resolve_deferred(env, deferred, nullv);
	} else if (work->rc != 0) {
		napi_value msg;
		napi_create_string_utf8(env, work->err[0] ? work->err : "recvWork failed", NAPI_AUTO_LENGTH, &msg);
		napi_value ex;
		napi_create_error(env, NULL, msg, &ex);
		napi_reject_deferred(env, deferred, ex);
		pi_request_free(&work->req);
	} else {
		napi_value obj = request_to_js(env, &work->req);
		napi_resolve_deferred(env, deferred, obj);
		pi_request_free(&work->req);
	}
	napi_delete_async_work(env, work->work);
	free(work);
}

static napi_value napi_recv_work(napi_env env, napi_callback_info info) {
	size_t argc = 2;
	napi_value args[2];
	if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return NULL;
	int fd = -1;
	int timeout_ms = -1;
	if (argc < 1 || get_int_arg(env, args[0], &fd) != 0) {
		throw_error(env, "recvWork requires a fd");
		return NULL;
	}
	if (argc >= 2 && get_int_arg(env, args[1], &timeout_ms) != 0) {
		throw_error(env, "timeoutMs must be a number");
		return NULL;
	}

	RecvWork *work = calloc(1, sizeof(*work));
	if (!work) {
		throw_error(env, "out of memory");
		return NULL;
	}
	pi_request_init(&work->req);
	work->fd = fd;
	work->timeout_ms = timeout_ms;

	napi_value promise;
	if (napi_create_promise(env, &work->deferred, &promise) != napi_ok) {
		free(work);
		throw_error(env, "cannot create promise");
		return NULL;
	}
	napi_value name;
	napi_create_string_utf8(env, "pi_recv_work", NAPI_AUTO_LENGTH, &name);
	if (napi_create_async_work(env, NULL, name, recv_work_execute, recv_work_complete, work, &work->work) != napi_ok) {
		napi_value msg, ex;
		napi_create_string_utf8(env, "cannot create async work", NAPI_AUTO_LENGTH, &msg);
		napi_create_error(env, NULL, msg, &ex);
		napi_reject_deferred(env, work->deferred, ex);
		free(work);
		return promise;
	}
	if (napi_queue_async_work(env, work->work) != napi_ok) {
		napi_delete_async_work(env, work->work);
		napi_value msg, ex;
		napi_create_string_utf8(env, "cannot queue async work", NAPI_AUTO_LENGTH, &msg);
		napi_create_error(env, NULL, msg, &ex);
		napi_reject_deferred(env, work->deferred, ex);
		free(work);
		return promise;
	}
	return promise;
}

static napi_value init(napi_env env, napi_value exports) {
	struct {
		const char *name;
		napi_callback cb;
	} fns[] = {
		{ "closeFd", napi_close_fd },
		{ "reply", napi_reply },
		{ "notify", napi_notify },
		{ "dup", napi_dup },
		{ "dup2", napi_dup2 },
		{ "recvWork", napi_recv_work },
	};
	for (size_t i = 0; i < sizeof(fns) / sizeof(fns[0]); i++) {
		napi_value fn;
		napi_create_function(env, fns[i].name, NAPI_AUTO_LENGTH, fns[i].cb, NULL, &fn);
		napi_set_named_property(env, exports, fns[i].name, fn);
	}
	napi_value op_run, op_stop, op_ping, op_interrupt;
	napi_create_uint32(env, PI_OP_RUN, &op_run);
	napi_create_uint32(env, PI_OP_STOP, &op_stop);
	napi_create_uint32(env, PI_OP_PING, &op_ping);
	napi_create_uint32(env, PI_OP_INTERRUPT, &op_interrupt);
	napi_value op_winch;
	napi_create_uint32(env, PI_OP_WINCH, &op_winch);
	napi_set_named_property(env, exports, "OP_RUN", op_run);
	napi_set_named_property(env, exports, "OP_STOP", op_stop);
	napi_set_named_property(env, exports, "OP_PING", op_ping);
	napi_set_named_property(env, exports, "OP_INTERRUPT", op_interrupt);
	napi_set_named_property(env, exports, "OP_WINCH", op_winch);
	napi_value busy;
	napi_create_int32(env, PI_REPLY_BUSY, &busy);
	napi_set_named_property(env, exports, "REPLY_BUSY", busy);
	return exports;
}

NAPI_MODULE(pi_daemon_sock, init);
