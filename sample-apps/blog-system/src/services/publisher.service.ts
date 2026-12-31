import { Operation, Service, ServiceParameters, setOperationSubject, useLog } from "@webda/core";
import { Post } from "../models/Post.model.js";

/**
 * Parameters for the Publisher service
 */
export class PublisherParameters extends ServiceParameters {}

/**
 * Publisher implementation
 * @WebdaModda
 */
export class Publisher<T extends PublisherParameters = PublisherParameters> extends Service<T> {
  /**
   * Publish a message
   * @param message message to publish
   * @returns the published message id
   */
  @Operation()
  publish(message: string): string {
    useLog("INFO", "Publishing message:", message);
    return "customid";
  }

  /**
   * Publish a post
   * @param postId uuid of the post to publish
   * @returns the post id and its new status
   */
  @Operation()
  async publishPost(postId: string): Promise<{ postId: string; status: string }> {
    // A service operation: tell the audit log which post it acts on
    setOperationSubject({ model: Post, key: postId });
    useLog("INFO", "Publishing post with ID:", postId);
    return { postId, status: "published" };
  }

  /**
   * Publish a post on another channel, step by step
   * @param postId uuid of the post to publish
   * @param channel where to publish it, with the credentials to use there
   * @param channel.name name of the channel
   * @param channel.token credentials of the channel
   * @yields each step once it is done
   */
  @Operation()
  async *syndicate(
    postId: string,
    channel: { name: string; token: string }
  ): AsyncGenerator<{ step: string; channel: string }> {
    setOperationSubject({ model: Post, key: postId });
    for (const step of ["render", "send"]) {
      yield { step, channel: channel.name };
    }
  }
}
