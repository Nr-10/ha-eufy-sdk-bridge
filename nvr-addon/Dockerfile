FROM ghcr.io/home-assistant/base:3.24

# Install Node.js
RUN apk add --no-cache nodejs

# Create application directory
WORKDIR /app

# Copy NVR server and interface
COPY server.mjs /app/server.mjs
COPY www/ /app/www/

# Internal NVR webserver port
EXPOSE 8099

# Start NVR webserver
CMD ["node", "/app/server.mjs"]
