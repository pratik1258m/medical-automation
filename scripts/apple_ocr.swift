import Foundation
import Vision
import ImageIO

guard CommandLine.arguments.count > 1 else { exit(1) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fputs("Failed to load image\n", stderr)
    exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .fast
req.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage: cgImg, options: [:]).perform([req])
for obs in (req.results ?? []) {
    if let top = obs.topCandidates(1).first {
        let b = obs.boundingBox
        print(String(format: "[y=%.2f,x=%.2f,c=%.2f] %@", 1.0 - b.midY, b.minX, top.confidence, top.string))
    }
}
