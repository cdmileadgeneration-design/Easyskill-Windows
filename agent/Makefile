# macOS agent lifecycle. This is intentionally separate from the Windows build
# because the Windows agent ships as a single esbuild SEA executable, while the
# macOS agent runs from source under a per-user launchd agent and Node.

PREFIX ?= $(HOME)/Library/Application Support/EasyskillAgent
PLIST_DIR ?= $(HOME)/Library/LaunchAgents
PLIST_NAME ?= com.easyskill.agent.plist
NODE ?= node
SHELL := /bin/bash

.PHONY: all install run stop uninstall build

all:
	@echo "Run 'make install' to install the macOS agent under $(PREFIX)"
	@echo "Run 'make run' to start the agent in the foreground"
	@echo "Run 'make stop' to stop and unload the agent"
	@echo "Run 'make uninstall' to remove both"

install:
	@mkdir -p "$(PREFIX)"
	@mkdir -p "$(PLIST_DIR)"
	@echo "Installing agent bundle to $(PREFIX)"
	@cp -f "$(CURDIR)/entry.js" \
	      "$(CURDIR)/monitor.js" \
	      "$(CURDIR)/lib.js" \
	      "$(CURDIR)/supervisor.js" \
	      "$(CURDIR)/package.json" \
	      "$(CURDIR)/config.macos.json" \
	      "$(PREFIX)/"
	@cp -f "$(CURDIR)/monitors/"*.js "$(PREFIX)/monitors/" 2>/dev/null || true
	@mkdir -p "$(PREFIX)/monitors"
	@cp -f "$(CURDIR)/monitors/"*.js "$(PREFIX)/monitors/" 2>/dev/null || true
	@chmod -R u+rw "$(PREFIX)"
	@echo "Installing launchd plist to $(PLIST_DIR)/$(PLIST_NAME)"
	@sed -e 's#__PREFIX__#$(PREFIX)#g' "$(CURDIR)/com.easyskill.agent.plist" > "$(PLIST_DIR)/$(PLIST_NAME)"
	@echo "Installed. Load with: launchctl load $(PLIST_DIR)/$(PLIST_NAME)"

run:
	@cd "$(PREFIX)" && "$(NODE)" entry.js --monitor

stop:
	@launchctl unload "$(PLIST_DIR)/$(PLIST_NAME)" 2>/dev/null || true
	@pkill -f "node entry.js" 2>/dev/null || true
	@echo "Agent stopped"

uninstall:
	@launchctl unload "$(PLIST_DIR)/$(PLIST_NAME)" 2>/dev/null || true
	@rm -f "$(PLIST_DIR)/$(PLIST_NAME)"
	@rm -rf "$(PREFIX)"
	@echo "Uninstalled agent from $(PREFIX)"

build:
	@echo "No macOS single-binary build yet. Run 'make install' instead."
	@false
