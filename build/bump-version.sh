#!/bin/sh
# Give every release one build number, used in the service-worker cache name, the ?v= on style.css and app.js,
# and the self-repair check in index.html. Run before each commit that changes app/.
set -e
cd "$(dirname "$0")/../app"
V=$(date -u +%Y%m%d%H%M%S)
sed -i "s/^const VERSION = 'shell-[0-9]*';/const VERSION = 'shell-$V';/; s/^const ASSET_V = '[0-9]*';/const ASSET_V = '$V';/" sw.js
sed -i "s/\(style\.css\|app\.js\)?v=[0-9]*/\1?v=$V/g; s/^  var V = '[0-9]*';/  var V = '$V';/" index.html
sed -i "s/--build: \"[0-9]*\"/--build: \"$V\"/" style.css
sed -i "s/^window.APP_BUILD = '[0-9]*';/window.APP_BUILD = '$V';/" app.js
echo "build $V"
