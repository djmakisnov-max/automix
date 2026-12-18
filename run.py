import os

import eventlet

eventlet.monkey_patch()

from automix.app import create_app

app, socketio = create_app()

if __name__ == '__main__':
    # Set FLASK_DEBUG=1 to enable debug mode. The autoloader/reloader is
    # disabled because it can hang with eventlet on Windows.
    debug = os.environ.get('FLASK_DEBUG', '0') == '1'
    socketio.run(app, host='0.0.0.0', port=5000, debug=debug, use_reloader=False)
