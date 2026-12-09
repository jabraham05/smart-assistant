# The sandbox image a generated capability's code actually runs inside.
# Minimal, project-controlled base - no agent-service source, no
# credentials, nothing beyond the Python runtime and this one fixed
# entrypoint. Per docs/poc2-generated-executable-capability-plan.md:
# this image must be pinned by DIGEST (not a mutable tag) wherever it's
# referenced from sandbox_runtime.py - build it, then record the digest
# `docker inspect --format='{{index .RepoDigests 0}}'` prints and use
# that, never `amy-sandbox:latest` or similar.
FROM python:3.12-slim

# Runs as a non-root user - never root, even inside the container.
RUN useradd --no-create-home --uid 10001 sandbox
COPY entrypoint.py /entrypoint.py
USER sandbox
WORKDIR /
ENTRYPOINT ["python", "/entrypoint.py"]
