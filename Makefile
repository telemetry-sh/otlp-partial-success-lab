JSONNET_VERSION ?= v0.22.0
TOOLS_DIR := $(CURDIR)/.tools
JSONNET_BIN := $(TOOLS_DIR)/jsonnet
JSONNETFMT_BIN := $(TOOLS_DIR)/jsonnetfmt

.PHONY: tools start check simulate telemetry clean

tools:
	mkdir -p $(TOOLS_DIR)
	GOBIN=$(TOOLS_DIR) go install \
		github.com/google/go-jsonnet/cmd/jsonnet@$(JSONNET_VERSION) \
		github.com/google/go-jsonnet/cmd/jsonnetfmt@$(JSONNET_VERSION)

start: tools
	JSONNET_BIN=$(JSONNET_BIN) npm start

check: tools
	$(JSONNETFMT_BIN) --test model/main.jsonnet
	JSONNET_BIN=$(JSONNET_BIN) npm run check

simulate: tools
	JSONNET_BIN=$(JSONNET_BIN) npm run simulate

telemetry: tools
	JSONNET_BIN=$(JSONNET_BIN) npm run telemetry

clean:
	rm -f $(JSONNET_BIN) $(JSONNETFMT_BIN)
