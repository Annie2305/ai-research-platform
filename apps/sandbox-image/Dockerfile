# Sandbox image for run_python (ADR-016, D-04, PR-8.5). Build from the repository root:
#   docker build -f apps/sandbox-image/Dockerfile -t arp-sandbox:py3.13-1 .
# Company CI passes its internal base image and Python package mirror; the defaults are the public ones:
#   docker build -f apps/sandbox-image/Dockerfile --build-arg BASE_IMAGE=<registry>/python:3.13.18-slim-bookworm \
#     --build-arg PIP_INDEX_URL=https://<pypi-mirror>/simple .
# The Sandbox Manager runs it by digest (SANDBOX_IMAGE). Nothing can be installed at runtime: pip is removed and the
# sandbox has no network. No `# syntax=` line, so the build pulls nothing but BASE_IMAGE and the pinned wheels.
ARG BASE_IMAGE=python:3.13.18-slim-bookworm
FROM ${BASE_IMAGE} AS build
ARG PIP_INDEX_URL=https://pypi.org/simple

COPY apps/sandbox-image/requirements.txt /opt/arp/requirements.txt
# Wheels only and --no-deps over a fully pinned list; `pip check` fails the build if a dependency is missing.
# Then pip itself is removed, and the manifest lists exactly what is importable (name==version, sorted).
RUN PIP_ROOT_USER_ACTION=ignore python -m pip install --no-cache-dir --disable-pip-version-check --no-deps \
      --only-binary=:all: --index-url "$PIP_INDEX_URL" -r /opt/arp/requirements.txt \
  && python -m pip check \
  && python -m pip uninstall -y -q pip \
  && python -c "import importlib.metadata as m; print('\n'.join(sorted({f\"{d.metadata['Name'].lower()}=={d.version}\" for d in m.distributions()})))" > /opt/arp/package-manifest.txt \
  && python -c "import platform; print(platform.python_version(), end='')" > /opt/arp/python-version \
  && python -c "import numpy, pandas, scipy, matplotlib, openpyxl, sklearn" \
  && chmod 0444 /opt/arp/package-manifest.txt /opt/arp/python-version /opt/arp/requirements.txt \
  && rm -rf /tmp && ln -s /work/.tmp /tmp \
  && mkdir -m 0755 /work /input /output
COPY apps/sandbox-image/run /opt/arp/run
RUN chmod 0555 /opt/arp/run

# A fresh root drops the base image's environment (GPG_KEY, PYTHON_SHA256, …): the sandbox environment is only
# what the Sandbox Manager sets (HOME, MPLBACKEND, PYTHONDONTWRITEBYTECODE) plus PATH and LANG.
FROM scratch
COPY --from=build / /
ENV PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8
USER 65534:65534
WORKDIR /work
CMD ["/opt/arp/run"]
