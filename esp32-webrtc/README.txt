esp32-webrtc/
├── CMakeLists.txt
├── sdkconfig
├── README.md
├── main/
│   ├── app_main.c
│   ├── signaling_ws.c        # WebSocket signaling client
│   ├── signaling_ws.h
│   ├── webrtc_peer.c         # WebRTC peer logic
│   ├── webrtc_peer.h
│   ├── audio/
│   │   ├── i2s_mic.c         # INMP441 input
│   │   ├── i2s_amp.c         # MAX98357A output
│   │   └── audio_pipeline.c
│   ├── video/
│   │   └── esp_eye_camera.c  # later: ESP-EYE WebRTC video
│   └── utils/
│       ├── json.c
│       └── logging.c
└── components/
    └── esp_webrtc/           # Espressif WebRTC solution

Execution order (ESP side)
    1. Wi-Fi connects
    2. WebSocket connects to signaling server
    3. Joins room "skull-01"
    4. Initializes WebRTC peer
    5. Initializes I2S audio
    6. Waits for offer
    7. Sends answer
    8. Streams audio

Why this is separate from servo code
    - WebRTC = real-time media engine
    - Servos = PWM + simple messages
    - Mixing them early = debugging nightmare