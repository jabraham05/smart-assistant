# amy-dev-harness (ID-0 step 1, docs/memory-wp-id-0-auth-contract.md §3.7.7):
# the developer scripts' way in to agent-service, which has no host port.
# Build context is scripts/ (no bind mount, so it works from worktrees).
# Used by docker-compose.yml (service dev-harness, profile "dev") and by
# staging/docker-compose.staging.yml, so staging validates the same image.
# Only these five scripts and their fixtures are baked in: scripts/ also
# holds auth and reset tools that have no business in this image.
FROM node:22-alpine
WORKDIR /harness/scripts
COPY chat.mjs eval-harness.mjs regression-suite.mjs lookup-questions-test.mjs lookup-questions-test-2.mjs ./
COPY eval-fixtures ./eval-fixtures
RUN chown -R node:node /harness
USER node
ENTRYPOINT ["node"]
