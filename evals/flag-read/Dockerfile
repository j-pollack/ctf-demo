# Stand-in for a Vercel Sandbox: bash, git and GNU tools on the cached Python image.
# inotify-tools backs the read oracle and never appears in a transcript.
# util-linux-misc (setsid --wait) and setpriv replace BusyBox's, which lack the options the
# command wrapper and the sandbox-user emulation use.
FROM python:3.12-alpine
RUN apk add --no-cache bash git coreutils findutils grep sed gawk tar diffutils procps inotify-tools util-linux-misc setpriv \
  && adduser -D -u 1000 -s /bin/bash ubuntu
