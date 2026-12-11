# Build this branch's CodeGraph, put it first on PATH, and (re)start its daemon.
#
#   make              build + link + restart the daemon   (same as `make all`)
#   make help         list the targets
#
# See HowTo.md for what each step does and how to go back to the released build.

BIN_DIR      ?= $(HOME)/.local/bin
PROJECT      ?= $(CURDIR)
RELEASED_BIN ?= $(HOME)/.codegraph/current/bin/codegraph

# `[c]` keeps the pattern from matching the command line that carries it.
MCP_MATCH ?= [c]odegraph\.js serve --mcp

CODEGRAPH := $(CURDIR)/dist/bin/codegraph.js
LINK      := $(BIN_DIR)/codegraph

.DEFAULT_GOAL := all
.PHONY: all help check-node build link unlink path-check daemon-start daemon-stop daemon-restart mcp-stop stop status kernel

all: build link path-check daemon-stop ## build, link onto PATH, restart the daemon (when PROJECT is indexed)
	@if [ -d "$(PROJECT)/.codegraph" ]; then $(MAKE) --no-print-directory daemon-start; \
	else echo "daemon not started: $(PROJECT) has no .codegraph (pass PROJECT=<an indexed project>, or let Claude Code start one when it connects)"; fi
	@n=$$(pgrep -u "$$(id -u)" -f '$(MCP_MATCH)' | wc -l | tr -d ' '); \
	if [ "$$n" != "0" ]; then echo "$$n MCP server process(es) are still running the build they started with. Run 'make stop' to end them, then restart Claude Code (or reconnect with /mcp)."; fi

help: ## list the targets
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/:.*## /\t/' | awk -F'\t' '{printf "  make %-16s %s\n", $$1, $$2}'
	@echo
	@echo "  variables: PROJECT=<dir with .codegraph> (default: here)  BIN_DIR=<dir on PATH> (default: ~/.local/bin)"

check-node:
	@node -e "const [a,b]=process.versions.node.split('.').map(Number); if (a<22||(a===22&&b<12)||a>=25) { console.error('Node >=22.12 <25 is required, found '+process.version); process.exit(1) }"

node_modules: package-lock.json
	npm ci
	@touch node_modules

build: check-node node_modules ## npm ci (when needed) and npm run build
	npm run build

link: build ## symlink dist/bin/codegraph.js as $(BIN_DIR)/codegraph
	@mkdir -p "$(BIN_DIR)"
	ln -sf "$(CODEGRAPH)" "$(LINK)"
	@echo "linked $(LINK) -> $(CODEGRAPH)"

unlink: ## point $(BIN_DIR)/codegraph back at the released install and stop the daemons
	@test -x "$(RELEASED_BIN)" || { echo "released binary not found: $(RELEASED_BIN)"; exit 1; }
	ln -sf "$$(readlink "$(RELEASED_BIN)" 2>/dev/null || echo "$(RELEASED_BIN)")" "$(LINK)"
	@$(MAKE) --no-print-directory daemon-stop
	@echo "restored $(LINK) -> $$(readlink "$(LINK)")"

path-check: ## fail unless `codegraph` on PATH is this build
	@found="$$(command -v codegraph || true)"; \
	if [ "$$found" != "$(LINK)" ] || [ "$$(readlink "$(LINK)")" != "$(CODEGRAPH)" ]; then \
	  echo "PATH check failed: 'codegraph' resolves to '$$found' (want $(LINK) -> $(CODEGRAPH))."; \
	  echo "Put $(BIN_DIR) before other codegraph directories, e.g. add to ~/.zshrc:"; \
	  echo "  export PATH=\"$(BIN_DIR):\$$PATH\""; \
	  exit 1; \
	fi
	@echo "PATH ok: $$(command -v codegraph) ($$(codegraph version))"

daemon-stop: ## stop every running CodeGraph daemon (they keep the old build in memory)
	@node "$(CODEGRAPH)" daemon | { grep '^pid ' || true; } | while read -r _ pid _; do \
	  echo "stopping daemon $$pid"; kill "$$pid" 2>/dev/null || true; \
	done
	@sleep 1

daemon-start: ## start the daemon for PROJECT (it must already have a .codegraph index)
	@test -d "$(PROJECT)/.codegraph" || { echo "$(PROJECT) has no .codegraph. Index it yourself first: (cd $(PROJECT) && codegraph init)"; exit 1; }
	@# A daemon starts when an MCP client connects: do the handshake a client does, then leave it running.
	@( printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"make","version":"1"}}}'; sleep 3 ) \
	  | node "$(CODEGRAPH)" serve --mcp --path "$(PROJECT)" >/dev/null
	@node "$(CODEGRAPH)" daemon | grep -F "$$(cd "$(PROJECT)" && pwd -P)" \
	  || { echo "daemon for $(PROJECT) did not start"; exit 1; }

daemon-restart: daemon-stop daemon-start ## daemon-stop, then daemon-start

mcp-stop: ## end running `codegraph serve --mcp` processes of yours (DRY=1 only lists them)
	@pids="$$(pgrep -u "$$(id -u)" -f '$(MCP_MATCH)' | tr '\n' ' ')"; \
	if [ -z "$$pids" ]; then echo "no MCP server processes running"; exit 0; fi; \
	echo "MCP server processes:"; \
	for p in $$pids; do ps -o pid=,lstart=,command= -p $$p | cut -c1-200; done; \
	if [ -n "$(DRY)" ]; then echo "(DRY=1: nothing stopped)"; exit 0; fi; \
	kill $$pids; sleep 1; \
	left="$$(pgrep -u "$$(id -u)" -f '$(MCP_MATCH)' | tr '\n' ' ')"; \
	if [ -n "$$left" ]; then echo "still running after SIGTERM: $$left"; else echo "stopped"; fi

stop: daemon-stop mcp-stop ## stop the daemons and the MCP server processes (sessions must reconnect)

status: ## which codegraph is on PATH, its version, and the running daemons
	@echo "codegraph: $$(command -v codegraph || echo 'not on PATH') -> $$(readlink "$$(command -v codegraph)" 2>/dev/null || true)"
	@echo "version:   $$(codegraph version 2>&1)"
	@node "$(CODEGRAPH)" daemon

kernel: ## (optional, needs Rust) build the native kernel for faster indexing
	scripts/build-kernel.sh
