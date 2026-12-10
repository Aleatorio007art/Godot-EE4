FROM node:22-bookworm-slim
ARG GODOT_VERSION=4.7.2-stable
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget unzip zip libfontconfig1 \
 && wget -q "https://github.com/godotengine/godot-builds/releases/download/${GODOT_VERSION}/Godot_v${GODOT_VERSION}_linux.x86_64.zip" -O /tmp/godot.zip \
 && unzip -q /tmp/godot.zip -d /opt && mv /opt/Godot_v* /opt/godot-bin && rm /tmp/godot.zip \
 && printf '#!/bin/sh\nexec /opt/godot-bin --headless "$@"\n' > /usr/local/bin/godot && chmod +x /usr/local/bin/godot
WORKDIR /app
COPY . .
RUN npm ci && mkdir /projects && chown node /projects
ENV GODOT_PATH=/usr/local/bin/godot
USER node
CMD ["node", "bridge.mjs"]
