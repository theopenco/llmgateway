#import "LoungeDevice.h"
#import <Photos/Photos.h>
#import <UIKit/UIKit.h>

@implementation LoungeDevice

+ (NSString *)moduleName { return @"NativeLoungeDevice"; }
+ (BOOL)requiresMainQueueSetup { return NO; }

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
	(const facebook::react::ObjCTurboModule::InitParams &)params {
	return std::make_shared<facebook::react::NativeLoungeDeviceSpecJSI>(params);
}

- (NSString *)appVersion {
	NSDictionary *info = NSBundle.mainBundle.infoDictionary;
	return [NSString stringWithFormat:@"%@ (%@)", info[@"CFBundleShortVersionString"],
									  info[@"CFBundleVersion"]];
}

- (void)haptic:(NSString *)kind {
	dispatch_async(dispatch_get_main_queue(), ^{
		if ([kind isEqualToString:@"selection"]) {
			[[UISelectionFeedbackGenerator new] selectionChanged];
			return;
		}
		NSDictionary<NSString *, NSNumber *> *notices = @{
			@"success" : @(UINotificationFeedbackTypeSuccess),
			@"warning" : @(UINotificationFeedbackTypeWarning),
			@"error" : @(UINotificationFeedbackTypeError),
		};
		NSNumber *notice = notices[kind];
		if (notice) {
			[[UINotificationFeedbackGenerator new]
				notificationOccurred:(UINotificationFeedbackType)notice.integerValue];
			return;
		}
		UIImpactFeedbackStyle style = [kind isEqualToString:@"medium"]
			? UIImpactFeedbackStyleMedium
			: UIImpactFeedbackStyleLight;
		[[[UIImpactFeedbackGenerator alloc] initWithStyle:style] impactOccurred];
	});
}

- (void)saveToPhotos:(NSString *)path
			   video:(BOOL)video
			 resolve:(RCTPromiseResolveBlock)resolve
			  reject:(RCTPromiseRejectBlock)reject {
	NSURL *url = [path hasPrefix:@"file://"] ? [NSURL URLWithString:path]
											 : [NSURL fileURLWithPath:path];
	[PHPhotoLibrary
		requestAuthorizationForAccessLevel:PHAccessLevelAddOnly
								   handler:^(PHAuthorizationStatus status) {
									   if (status != PHAuthorizationStatusAuthorized &&
										   status != PHAuthorizationStatusLimited) {
										   reject(@"PHOTOS_DENIED",
												  @"Allow The Lounge to add to your photos in "
												  @"iOS Settings, then try again.",
												  nil);
										   return;
									   }
									   [[PHPhotoLibrary sharedPhotoLibrary]
										   performChanges:^{
											   if (video) {
												   [PHAssetChangeRequest
													   creationRequestForAssetFromVideoAtFileURL:url];
											   } else {
												   [PHAssetChangeRequest
													   creationRequestForAssetFromImageAtFileURL:url];
											   }
										   }
										   completionHandler:^(BOOL success, NSError *error) {
											   if (success) {
												   resolve(nil);
											   } else {
												   reject(@"PHOTOS_FAILED",
														  @"This could not be saved to Photos. Try "
														  @"sharing it instead.",
														  error);
											   }
										   }];
								   }];
}

@end
