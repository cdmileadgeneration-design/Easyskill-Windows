macOS standalone agent
----------------------

This folder is self-contained. Copy the whole folder to the Mac, then:

1. Open Terminal and cd into this folder.
2. Run:  npm install
3. Run:  ./run.sh
   - It will ask for the name to show on the dashboard.
   - Or pass a name directly: ./run.sh --name "Office-MBP"

To run it in the background on the Mac:

  nohup ./run.sh --name "Office-MBP" > agent.log 2>&1 &

To stop it later:

  kill $(cat agent.pid)   # if you saved the pid
  # or find and kill the node process running index.js

Important on macOS:
- Screen recording permission is required for screenshots.
- Accessibility permission may be required for the activity monitor.
- By default screenshots are disabled. To enable them, edit index.js and set
  enableScreenshots: true in the DEFAULTS object.

Dashboard server: http://3.111.38.240/
