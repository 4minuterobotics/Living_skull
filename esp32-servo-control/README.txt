esp32-servo-control/
├── platformio.ini     # or Arduino IDE sketch
├── src/
│   └── main.cpp
├── README.md
└── pins.md


Purpose
    - WebSocket client
    - Receives JSON commands like:
        { "pan": 90, "tilt": 45, "jaw": 30 }

Why this stays Arduino-style
    - Easier to reason about timing
    - Easier servo tuning
    - No reason to pull WebRTC complexity in
    - Later you can merge firmware if you want — but start separated  

    