# syntax=docker/dockerfile:1
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS node-tools
FROM docker:28-dind

ARG USERNAME=node
ARG USER_UID=1000
ARG USER_GID=${USER_UID}

ENV PNPM_HOME=/home/${USERNAME}/.local/share/pnpm
ENV PATH=/opt/node/bin:/opt/pnpm/bin:${PNPM_HOME}:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN --mount=type=bind,source=.tool-versions,target=/tmp/.tool-versions,readonly \
	--mount=from=node-tools,source=/usr/local,target=/tmp/node,readonly \
	apk add --no-cache \
		bash \
		binutils \
		curl \
		git \
		libstdc++ \
		libatomic \
		sudo \
		shadow \
		nano \
		openssh-client \
		ca-certificates \
		python3 \
		make \
		g++ \
		libc6-compat \
		xz \
	&& NODE_VERSION="$(awk '$1 == "nodejs" { print $2 }' /tmp/.tool-versions)" \
	&& PNPM_VERSION="$(awk '$1 == "pnpm" { print $2 }' /tmp/.tool-versions)" \
	&& test -n "${NODE_VERSION}" \
	&& test -n "${PNPM_VERSION}" \
	&& mkdir -p /opt/node/bin /opt/node/lib \
	&& cp -a /tmp/node/bin/node /tmp/node/bin/npm /tmp/node/bin/npx /opt/node/bin/ \
	&& cp -a /tmp/node/lib/node_modules /opt/node/lib/ \
	&& test "$(node --version)" = "v${NODE_VERSION}" \
	&& npm install --global --prefix /opt/pnpm "pnpm@${PNPM_VERSION}" \
	&& test "$(pnpm --version)" = "${PNPM_VERSION}" \
	&& addgroup -g ${USER_GID} ${USERNAME} \
	&& adduser -D -u ${USER_UID} -G ${USERNAME} -s /bin/bash ${USERNAME} \
	&& addgroup ${USERNAME} docker \
	&& echo "${USERNAME} ALL=(root) NOPASSWD:ALL" > /etc/sudoers.d/${USERNAME} \
	&& chmod 0440 /etc/sudoers.d/${USERNAME} \
	&& mkdir -p /home/${USERNAME}/.local/share/pnpm /workspaces \
	&& chown -R ${USERNAME}:${USERNAME} /home/${USERNAME} /workspaces

WORKDIR /workspaces

VOLUME ["/var/lib/docker"]
