module.exports = {
  apps: [
    {
      name: "omni-bot",
      script: "dist/server.js",
      restart_delay: 3000,
      max_restarts: 10,
      kill_timeout: 5000,
      env: {
        NODE_ENV: "production",
        PORT: 3000,
      },
    },
  ],
};
