# OutboundIQ x Amazon Connect POC - developer task runner.
#
# POSIX make (Linux/macOS/Git Bash/WSL). On native Windows PowerShell, run the
# equivalent `npm` commands inside each component directory instead.

ENV ?= dev

# All components (workflow runtime + CDK apps).
# infra-lambdas bundles both workflow components at synth, so they are installed
# before it (order matters for `make install`).
COMPONENTS := workflow-outbound-campaign workflow-outboundiq-number-import infra-cicd infra-connect infra-connect-admin infra-lambdas infra-campaign
# Deployable CDK apps, in dependency order (cicd is a one-time bootstrap).
DEPLOY_ORDER := infra-connect infra-connect-admin infra-lambdas infra-campaign

.PHONY: help install typecheck lint test ci format format-check clean bootstrap deploy $(DEPLOY_ORDER)

help:
	@echo "Targets:"
	@echo "  install      - npm ci in every component"
	@echo "  typecheck    - tsc --noEmit in every component"
	@echo "  lint         - eslint in every component"
	@echo "  test         - unit tests in every component"
	@echo "  format-check - prettier --check in every component"
	@echo "  ci           - typecheck + lint + format-check + test in every component"
	@echo "  format       - prettier --write in every component"
	@echo "  bootstrap  - deploy infra-cicd (one-time; org/repo default to this repo)"
	@echo "  deploy     - cdk deploy the infra apps in dependency order (ENV=$(ENV))"
	@echo "  clean      - remove node_modules, dist, cdk.out, coverage"

install:
	@for c in $(COMPONENTS); do echo "== install $$c =="; (cd $$c && npm ci) || exit 1; done

typecheck:
	@for c in $(COMPONENTS); do echo "== typecheck $$c =="; (cd $$c && npm run typecheck) || exit 1; done

lint:
	@for c in $(COMPONENTS); do echo "== lint $$c =="; (cd $$c && npm run lint) || exit 1; done

test:
	@for c in $(COMPONENTS); do echo "== test $$c =="; (cd $$c && npm test) || exit 1; done

format:
	@for c in $(COMPONENTS); do echo "== format $$c =="; (cd $$c && npm run format) || exit 1; done

format-check:
	@for c in $(COMPONENTS); do echo "== format-check $$c =="; (cd $$c && npm run format:check) || exit 1; done

ci: typecheck lint format-check test

bootstrap:
	cd infra-cicd && npx cdk deploy --require-approval never

# Deploy the infra apps in dependency order for the target environment.
deploy: $(DEPLOY_ORDER)

$(DEPLOY_ORDER):
	@echo "== deploy $@ (env=$(ENV)) =="
	cd $@ && npx cdk deploy --all --require-approval never --context environment=$(ENV)

clean:
	@for c in $(COMPONENTS); do \
		echo "== clean $$c =="; \
		rm -rf $$c/node_modules $$c/dist $$c/cdk.out $$c/coverage; \
	done
