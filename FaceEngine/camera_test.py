
import cv2

camera = cv2.VideoCapture(0, cv2.CAP_V4L2)

if not camera.isOpened():
    print("ERROR: Camera could not be opened.")
    exit(1)

camera.set(cv2.CAP_PROP_FRAME_WIDTH, 1280)
camera.set(cv2.CAP_PROP_FRAME_HEIGHT, 720)

print("Camera started. Press Q to exit.")

while True:
    success, frame = camera.read()

    if not success:
        print("ERROR: Frame capture failed.")
        break

    cv2.imshow("ZeroKey - Camera Test", frame)

    if cv2.waitKey(1) & 0xFF == ord("q"):
        break

camera.release()
cv2.destroyAllWindows()
