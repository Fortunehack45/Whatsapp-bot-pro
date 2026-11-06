module.exports = {
  apps: [
    {
      name: "omni-bot",
      script: "server.ts",
      interpreter: "node",
      interpreter_args: "--import tsx",
      restart_delay: 3000,
      max_restarts: 10,
      env: {
        NODE_ENV: "production",
        PORT: 3000,
      },
    },
  ],
};
