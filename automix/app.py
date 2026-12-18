import os
from flask import Flask, render_template, send_from_directory
from automix.config import Config
from automix.extensions import socketio


BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def create_app(config_class=Config):
    app = Flask(
        __name__,
        static_folder=os.path.join(BASE_DIR, 'static'),
        template_folder=os.path.join(BASE_DIR, 'templates'),
    )
    app.config.from_object(config_class)

    # Ensure directories exist
    os.makedirs(app.config['UPLOAD_FOLDER'], exist_ok=True)
    os.makedirs(app.config['OUTPUT_FOLDER'], exist_ok=True)

    # Register extensions
    socketio.init_app(app, cors_allowed_origins="*")

    # Register blueprints
    from automix.routes.tracks import tracks_bp
    from automix.routes.mixer import mixer_bp
    from automix.routes.playback import playback_bp
    from automix.sockets.playback_socket import setup_socket_events

    app.register_blueprint(tracks_bp)
    app.register_blueprint(mixer_bp)
    app.register_blueprint(playback_bp)
    setup_socket_events(socketio)

    # Serve main page
    @app.route('/')
    def index():
        return render_template('index.html')

    # Serve mixed output files for download
    @app.route('/outputs/<path:filename>')
    def output_file(filename):
        return send_from_directory(app.config['OUTPUT_FOLDER'], filename, as_attachment=True)

    return app, socketio
